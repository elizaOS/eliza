// spec/cloud/billing/subscriptionCommands.md, "Story: Review a plan change before I confirm it"; spec/cloud/billing/subscriptionCommands.md, "Story: Change or cancel my plan without paying twice"; spec/cloud/billing/subscriptionCommands.md, "Story: Get the plan I paid for"; spec/cloud/billing/subscriptionCommands.md, "Story: See my commands"
import { deploymentLayer, parseProfile } from "@elizaos/cloud";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__billing__subscriptionCommands.conformance.ts";
import type { Command, CommandEffect, Event } from "../../gen/cloud__billing__subscriptionCommands.ts";
import type { CommandKind, Subscription } from "../../gen/cloud__billing__subscriptions.ts";
import { openRenewal } from "../../src/billing/allowance.vibe";
import { commandRow, prepareCancellation, stepCommand } from "../../src/billing/commands.vibe";
import { requestDigest } from "../../src/shared/dispatch-once.vibe";
import { consumeReviewedPlanQuote, readReviewedPlanQuote, saveReviewedPlanQuote } from "../../src/billing/plan-quotes.vibe";
import { insertPlanCommand, lockOrganization, newPlanReview, readPlanCommand, savePlanCommand, stepPlanCommand } from "../../src/billing/plan-command-state.vibe";
import { wirePlanKey } from "../../src/billing/plans.vibe";
import { readSubscription } from "../../src/billing/subscriptions.vibe";
import type { Tx } from "../../src/store/connection.vibe";
import { ledger, within } from "../support/ledger.ts";
import { catalogPrices, secrets, testProfile } from "../support/profile.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

const sender = Schema.decodeUnknownSync(Schema.Struct({ agentId: Schema.String, actorId: Schema.String, connector: Schema.String }));
const cloud = ledger();
const organizationId = "org1";
const userId = "user1";
const binding = {
  customerId: "cus1",
  subscriptionItemId: "si_conformance",
  sourcePriceId: catalogPrices[0].priceId,
  targetPriceId: catalogPrices[1].priceId,
};

const profile = await Effect.runPromise(parseProfile(testProfile("http://127.0.0.1:9")));
const deployment = deploymentLayer(profile, "staging").pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(secrets))));

const owner = { organizationId, userId };
type Position = { kind: "empty"; now: number } | { kind: "quote" | "reviewed" | "cancel"; id: string };
let position: Position = { kind: "empty", now: 0 };
let emitted: ReadonlyArray<CommandEffect> = [];

function seedSubscription(tx: Tx, sub: Subscription, kind: CommandKind, at: number) {
  return Effect.gen(function* () {
    if (sub.status !== "Active" || sub.customer.tag !== "PinnedCustomer" || sub.planned.tag !== "NoPlannedChange" || sub.liveCommand.tag !== "NoLiveCommand") return;
    yield* tx.query(
      `INSERT INTO subscriptions (key, state, revision, status, plan_key, customer_id, provider_subscription_id,
        period_start, period_end, cancel_at_period_end, pending_plan_key, dunning_started_at, dunning_ends_at, live_command,
        policy_generation, stale_after, updated_at)
       VALUES ($1, $2::jsonb, $3, 'active', $4, $5, $6, $7, $8, $9, NULL, NULL, NULL, NULL, 0, $10, $11)
       ON CONFLICT (key) DO UPDATE SET state = excluded.state, revision = excluded.revision, status = excluded.status,
         plan_key = excluded.plan_key, customer_id = excluded.customer_id, provider_subscription_id = excluded.provider_subscription_id,
         period_start = excluded.period_start, period_end = excluded.period_end, cancel_at_period_end = excluded.cancel_at_period_end,
         pending_plan_key = NULL, dunning_started_at = NULL, dunning_ends_at = NULL, live_command = NULL, updated_at = excluded.updated_at`,
      [
        organizationId,
        JSON.stringify(sub),
        sub.revision,
        wirePlanKey(sub.planKey),
        sub.customer.customerId,
        sub.subscriptionId === "" ? null : sub.subscriptionId,
        sub.periodStart,
        sub.periodEnd,
        sub.cancelAtPeriodEnd,
        at + 300_000,
        at,
      ],
    );
    if (kind === "UpgradeCommand" && sub.planKey !== "Free" && sub.periodStart >= 0 && sub.periodStart < sub.periodEnd) {
      yield* Effect.provide(
        openRenewal(tx, organizationId, { invoiceId: "conformance-renewal", planKey: sub.planKey, startsAt: sub.periodStart, endsAt: sub.periodEnd }, at),
        deployment,
      );
    }
  });
}

function current(tx: Tx, position: Position): Effect.Effect<Command, unknown> {
  return Effect.gen(function* () {
    switch (position.kind) {
      case "empty": return newPlanReview(position.now);
      case "quote": return (yield* readReviewedPlanQuote(tx, owner, position.id)).command;
      case "reviewed": {
        const record = yield* readPlanCommand(tx, position.id, false);
        if (record === undefined || record.organizationId !== organizationId) throw new Error("Missing reviewed command");
        return record.command;
      }
      case "cancel": {
        const row = yield* commandRow(tx, position.id, false);
        const sub = yield* readSubscription(tx, organizationId);
        if (row?.kind !== "cancel" || row.organizationId !== organizationId ||
            row.receipt.providerKey.providerId !== `${sub.subscriptionId}:${position.id}`) throw new Error("Invalid stored cancellation");
        const { receipt } = row;
        return {
          ...newPlanReview(0), kind: "CancelCommand", commandId: row.commandId, subscriptionId: sub.subscriptionId,
          expectedRevision: row.expectedRevision, resultRevision: row.resultRevision ?? 0, createdAt: row.createdAt,
          phase: sub.liveCommand.tag === "Live" ? "Running" : receipt.settlement === "Succeeded" ? "Applied" : "Failed",
          receipt: { ...receipt, providerKey: { ...receipt.providerKey, providerId: row.commandId } },
        } satisfies Command;
      }
    }
  });
}

async function dispatch(_key: string, event: Event, rawSender: unknown): Promise<"accepted" | "refused"> {
  const by = tracedOwner(sender(rawSender));
  const done = await cloud.run(within((tx) => Effect.gen(function* () {
    yield* lockOrganization(tx, organizationId);
    const before = yield* current(tx, position);
    const now = before.receipt.session.now;
    if (event.type === "confirm" && (position.kind === "quote" || position.kind === "empty")) {
      yield* seedSubscription(tx, event.sub, event.kind, now);
    }
    const { state, out } = yield* stepPlanCommand(tx, organizationId, before, event, by, now);
    let next: Position;
    if (state.phase === "NoCommand") {
      next = { kind: "empty", now: state.receipt.session.now };
    } else if (state.phase === "Quoted") {
      if (state.kind !== "UpgradeCommand" && state.kind !== "DowngradeCommand" && state.kind !== "UndoCommand") throw new Error("Unexpected quoted command kind");
      const schedule = scheduleBinding(state);
      yield* saveReviewedPlanQuote(tx, owner, state.kind, { command: state, binding, schedule });
      next = { kind: "quote", id: state.quote.quoteId };
    } else if (state.kind === "CancelCommand") {
      const row = { commandId: state.commandId, organizationId, kind: "cancel" as const, expectedRevision: state.expectedRevision, createdAt: state.createdAt };
      if (event.type === "confirm") {
        const prepared = prepareCancellation(state.subscriptionId, state.commandId, event.digest, now);
        yield* stepCommand(tx, row, { event: prepared, by, now });
        yield* stepCommand(tx, row, { event: { type: "claim" }, by, now });
      } else if (event.type === "finish") {
        if (event.resultRevision > 0) yield* tx.query("UPDATE subscription_commands SET result_revision=$2 WHERE key=$1", [row.commandId, event.resultRevision]);
      } else if (event.type === "elapse" || event.type === "send" || event.type === "receiveReply" || event.type === "resolve" || event.type === "loseExecutor") {
        yield* stepCommand(tx, row, { event, by, now });
      } else throw new Error(`Unexpected cancellation event ${event.type}`);
      next = { kind: "cancel", id: state.commandId };
    } else {
      const schedule = scheduleBinding(state);
      if (event.type === "confirm") {
        const quote = yield* consumeReviewedPlanQuote(tx, owner, state.quote.quoteId);
        yield* insertPlanCommand(tx, { organizationId, ...quote, command: state, confirmationDigest: event.digest }, now);
      } else {
        const record = yield* readPlanCommand(tx, state.commandId, true);
        if (record === undefined || record.organizationId !== organizationId) throw new Error("Missing reviewed command");
        yield* savePlanCommand(tx, { ...record, command: state, schedule }, now);
      }
      next = { kind: "reviewed", id: state.commandId };
    }
    if (next.kind === "cancel" || next.kind === "reviewed") {
      const sub = yield* readSubscription(tx, organizationId);
      const holding = state.phase === "Running" || state.phase === "AwaitingPayment";
      if (holding ? sub.liveCommand.tag !== "Live" || sub.liveCommand.commandId !== next.id : sub.liveCommand.tag !== "NoLiveCommand") {
        throw new Error(`Subscription command slot disagrees with ${state.phase}`);
      }
    }
    return { next, out };
  })));
  emitted = done.kind === "done" ? done.value.out : [];
  if (done.kind === "done") {
    position = done.value.next;
    return "accepted";
  }
  if (done.tag === "Rejected") return "refused";
  throw new Error(`Stepping the subscription command failed with ${done.tag}`, { cause: done.error });
}

function scheduleBinding(command: Command) {
  const work = command.schedule;
  if (work.tag !== "ReviewedExisting" && work.tag !== "ScheduleVerified") return undefined;
  return { scheduleId: work.scheduleId, phaseDigest: requestDigest({ schedule: work.scheduleId }), currentProration: "none" as const };
}

async function observe(): Promise<Command> {
  const done = await cloud.run(within((tx) => current(tx, position)));
  if (done.kind === "failed") throw new Error(`Reading the subscription command failed with ${done.tag}`, { cause: done.error });
  return done.value;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    position = { kind: "empty", now: 0 };
    emitted = [];
    await cloud.reset([organizationId]);
    await cloud.sql("INSERT INTO accounts (key, state, revision, organization_id, status, created_at, updated_at) VALUES ($1, '{}'::jsonb, 1, $2, 'active', 0, 0)", [userId, organizationId]);
  },
  dispatch,
  observe,
  observeOutput: () => emitted,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys: ["a"] };
