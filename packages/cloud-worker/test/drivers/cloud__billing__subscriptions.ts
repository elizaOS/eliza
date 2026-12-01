// spec/cloud/billing/subscriptions.md, "Story: Keep my plan as the provider says it is"; spec/cloud/billing/subscriptions.md, "Story: Change my plan one command at a time"
import type { Driver, Options } from "../../gen/cloud__billing__subscriptions.conformance.ts";
import type { Event, Subscription, SubscriptionEffect, SubscriptionStatus } from "../../gen/cloud__billing__subscriptions.ts";
import { wirePlanKey } from "../../src/billing/plans.vibe";
import { readSubscription, sendSubscription } from "../../src/billing/subscriptions.vibe";
import { ledger, within } from "../support/ledger.ts";

const cloud = ledger();
const organizationId = "org-a";
let emitted: ReadonlyArray<SubscriptionEffect> = [];
let policyGeneration = 0;

const wireStatus: Readonly<Record<SubscriptionStatus, string>> = {
  NoSubscription: "none",
  Pending: "pending",
  Incomplete: "incomplete",
  Active: "active",
  Dunning: "dunning",
  PastDue: "past_due",
  Unpaid: "unpaid",
  Canceled: "canceled",
  IncompleteExpired: "incomplete_expired",
};

async function dispatch(_key: string, event: Event): Promise<"accepted" | "refused"> {
  const now = event.type === "reconcile" || event.type === "expireDunning" ? event.now : 0;
  const done = await cloud.run(within((tx) => sendSubscription(tx, organizationId, event, now)));
  emitted = done.kind === "done" ? done.value.out : [];
  if (done.kind === "done") {
    if (emitted.some((action) => action.tag === "PolicyChanged")) policyGeneration++;
    return "accepted";
  }
  if (done.tag === "Rejected") return "refused";
  throw new Error(`stepping the subscription failed with ${done.tag}`, { cause: done.error });
}

async function observe(): Promise<Subscription> {
  const done = await cloud.run(within((tx) => readSubscription(tx, organizationId)));
  if (done.kind === "failed") throw new Error(`reading the subscription failed with ${done.tag}`, { cause: done.error });
  const state = done.value;
  const rows = await cloud.sql(
    "SELECT status, plan_key, customer_id, provider_subscription_id, period_start, period_end, cancel_at_period_end, pending_plan_key, live_command, policy_generation FROM subscriptions WHERE key = $1",
    [organizationId],
  );
  const row = rows[0];
  if (row !== undefined) {
    const customerId = state.customer.tag === "PinnedCustomer" ? state.customer.customerId : null;
    const providerSubscriptionId = state.subscriptionId === "" ? null : state.subscriptionId;
    const pendingPlanKey = state.planned.tag === "DowngradeAtRenewal" ? wirePlanKey(state.planned.planKey) : null;
    const liveCommand = state.liveCommand.tag === "Live" ? state.liveCommand.commandId : null;
    if (
      row.status !== wireStatus[state.status] ||
      row.plan_key !== wirePlanKey(state.planKey) ||
      row.customer_id !== customerId ||
      row.provider_subscription_id !== providerSubscriptionId ||
      Number(row.period_start) !== state.periodStart ||
      Number(row.period_end) !== state.periodEnd ||
      row.cancel_at_period_end !== state.cancelAtPeriodEnd ||
      row.pending_plan_key !== pendingPlanKey ||
      row.live_command !== liveCommand ||
      Number(row.policy_generation) !== policyGeneration
    ) {
      throw new Error(`subscriptions columns disagree with state ${JSON.stringify(state)}`);
    }
  }
  return state;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    emitted = [];
    policyGeneration = 0;
    await cloud.reset([organizationId]);
  },
  dispatch,
  observe,
  observeOutput: () => emitted,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys: ["a"] };
