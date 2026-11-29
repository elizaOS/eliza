// spec/cloud/billing/subscriptionCommands.md, "Story: Review a plan change before I confirm it"; spec/cloud/billing/subscriptionCommands.md, "Story: Change or cancel my plan without paying twice"; spec/cloud/billing/subscriptionCommands.md, "Story: Get the plan I paid for"; spec/cloud/billing/subscriptionCommands.md, "Story: See my commands"
import { deploymentLayer, parseProfile } from "@elizaos/cloud";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__billing__subscriptionCommands.conformance.ts";
import type { Command, CommandEffect, Event } from "../../gen/cloud__billing__subscriptionCommands.ts";
import type { CommandKind, Subscription } from "../../gen/cloud__billing__subscriptions.ts";
import { openRenewal } from "../../src/billing/allowance.vibe";
import { loadPlanCommandState, stepPlanCommand } from "../../src/billing/plan-command-state.vibe";
import { wirePlanKey } from "../../src/billing/plans.vibe";
import { readSubscription } from "../../src/billing/subscriptions.vibe";
import type { Tx } from "../../src/store/connection.vibe";
import { ledger, within } from "../support/ledger.ts";
import { catalogPrices, secrets, testProfile } from "../support/profile.ts";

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

let commandId: string | undefined;
let now = 0;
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

async function dispatch(_key: string, event: Event, by: unknown): Promise<"accepted" | "refused"> {
  const actor = sender(by);
  const done = await cloud.run(within((tx) => Effect.gen(function* () {
    if (event.type === "confirm" && commandId === undefined) {
      yield* seedSubscription(tx, event.sub, event.kind, now);
    }
    const stepped = yield* stepPlanCommand(tx, { organizationId, userId, binding, commandId, now }, event, actor);
    if (stepped.state.phase !== "NoCommand" && stepped.state.phase !== "Quoted") {
      const sub = yield* readSubscription(tx, organizationId);
      const holding = stepped.state.phase === "Running" || stepped.state.phase === "AwaitingPayment";
      if (holding ? sub.liveCommand.tag !== "Live" || sub.liveCommand.commandId !== stepped.state.commandId : sub.liveCommand.tag !== "NoLiveCommand") {
        throw new Error(`subscription liveCommand ${JSON.stringify(sub.liveCommand)} disagrees with command phase ${stepped.state.phase}`);
      }
    }
    return stepped;
  })));
  emitted = done.kind === "done" ? done.value.out : [];
  if (done.kind === "done") {
    now = done.value.state.receipt.session.now;
    if (done.value.state.commandId !== "") commandId = done.value.state.commandId;
    return "accepted";
  }
  if (done.tag === "Rejected") return "refused";
  throw new Error(`stepping the subscription command failed with ${done.tag}`, { cause: done.error });
}

async function observe(): Promise<Command> {
  const done = await cloud.run(within((tx) => loadPlanCommandState(tx, organizationId, commandId, now, false)));
  if (done.kind === "failed") throw new Error(`reading the subscription command failed with ${done.tag}`, { cause: done.error });
  return done.value.state;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    commandId = undefined;
    now = 0;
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
