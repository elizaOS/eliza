// spec/cloud/billing/checkout.md, "Story: Subscribe once, whichever screen or payer finishes it"
import type { Driver, Options } from "../../gen/cloud__billing__checkout.conformance.ts";
import type { Checkout, Event } from "../../gen/cloud__billing__checkout.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";
import { checkoutColumns, checkoutRows } from "../../src/billing/checkout.vibe";
import { loadRow, stepRow } from "../../src/store/rows.vibe";
import { identityDriverLedger, within } from "../support/ledger.ts";

const cloud = identityDriverLedger();
const keys = ["a"];
const organization = (key: string) => `org-${key}`;
const commandId = (key: string) => `checkout-${key}`;

async function dispatch(key: string, event: Event, sender?: unknown): Promise<"accepted" | "refused"> {
  const by = sender as SessionOwner;
  return cloud.dispatch(
    key,
    within((tx) => stepRow(tx, checkoutRows, commandId(key), { event, by, now: 0 }, (state) => {
      const cols = checkoutColumns(state, 0);
      return {
        ...cols,
        organization_id: organization(key),
        user_id: cloud.person(key),
        idempotency_key: commandId(key),
        digest: commandId(key),
        plan_key: cols.plan_key === "" ? "plus_monthly" : cols.plan_key,
        created_at: 0,
      };
    })),
    (value) => value.out.out,
  );
}

async function observe(key: string): Promise<Checkout> {
  const done = await cloud.run(within((tx) => loadRow(tx, checkoutRows, commandId(key), false)));
  if (done.kind === "failed") throw new Error(`reading the checkout failed with ${done.tag}`, { cause: done.error });
  return done.value.state;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    await cloud.resetPeople(keys);
    await cloud.sql("TRUNCATE checkouts");
  },
  dispatch,
  observe,
  observeOutput: cloud.observeOutput,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys, walks: 20, steps: 25 };
