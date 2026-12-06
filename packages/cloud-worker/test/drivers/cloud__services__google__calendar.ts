// spec/cloud/services/google/calendar.md, "Story: Change an event only at the revision I read"
import { Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__services__google__calendar.conformance.ts";
import type { Event, Write } from "../../gen/cloud__services__google__calendar.ts";
import { readCalendarWriteState, stepCalendarWriteState } from "../../src/services/google/calendar.vibe";
import { ledger, within } from "../support/ledger.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

const sender = Schema.decodeUnknownSync(Schema.Struct({ agentId: Schema.String, actorId: Schema.String, connector: Schema.String }));
const cloud = ledger();
const keys = ["a", "b"];
const fallbackNow = new Map<string, number>();

async function dispatch(key: string, event: Event, rawSender: unknown) {
  const by = tracedOwner(sender(rawSender));
  const currentNow = fallbackNow.get(key) ?? 0;
  const done = await cloud.run(within((tx) => stepCalendarWriteState(tx, key, event, by, currentNow)));
  if (done.kind === "done") {
    if (done.value.op === "NoWrite") fallbackNow.set(key, done.value.receipt.session.now);
    return "accepted" as const;
  }
  if (done.tag === "Rejected") return "refused" as const;
  throw new Error(`calendar write step failed with ${done.tag}`, { cause: done.error });
}

async function observe(key: string): Promise<Write> {
  const currentNow = fallbackNow.get(key) ?? 0;
  const done = await cloud.run(within((tx) => readCalendarWriteState(tx, key, currentNow)));
  if (done.kind === "failed") throw new Error(`reading calendar write failed with ${done.tag}`, { cause: done.error });
  return done.value;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    fallbackNow.clear();
    await cloud.reset(["org1"]);
    await cloud.sql(
      "INSERT INTO accounts (key, state, revision, organization_id, status, created_at, updated_at) VALUES ('user1', '{}'::jsonb, 1, 'org1', 'active', 0, 0)",
    );
  },
  dispatch,
  observe,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys };
