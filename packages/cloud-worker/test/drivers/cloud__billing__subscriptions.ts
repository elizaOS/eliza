// spec/cloud/billing/subscriptions.md, "Story: Keep my plan as the provider says it is"; spec/cloud/billing/subscriptions.md, "Story: Change my plan one command at a time"
import type { Driver, Options } from "../../gen/cloud__billing__subscriptions.conformance.ts";
import type { Event, Subscription } from "../../gen/cloud__billing__subscriptions.ts";
import { readSubscription, stepSubscriptionRow } from "../../src/billing/subscriptions.vibe";
import { identityDriverLedger, within } from "../support/ledger.ts";

const cloud = identityDriverLedger();
const keys = ["a"];
const organization = (key: string) => `org-${key}`;

async function dispatch(key: string, event: Event): Promise<"accepted" | "refused"> {
  return cloud.dispatch(
    key,
    within((tx) => stepSubscriptionRow(tx, organization(key), event, 0)),
    (value) => value.out,
  );
}

async function observe(key: string): Promise<Subscription> {
  const done = await cloud.run(within((tx) => readSubscription(tx, organization(key))));
  if (done.kind === "failed") throw new Error(`reading the subscription failed with ${done.tag}`, { cause: done.error });
  return done.value;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    await cloud.reset(keys.map(organization));
    await cloud.sql("TRUNCATE subscriptions");
  },
  dispatch,
  observe,
  observeOutput: cloud.observeOutput,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys, walks: 20, steps: 25 };
