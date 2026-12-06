// spec/cloud/services/google/mailOperations.md, "Story: Change or send from my mailbox once, as I reviewed it"
import { Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__services__google__mailOperations.conformance.ts";
import type { Event, Operation } from "../../gen/cloud__services__google__mailOperations.ts";
import { readMailOperationState, stepMailOperationState } from "../../src/services/google/mail-operations.vibe";
import { ledger, within } from "../support/ledger.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

const sender = Schema.decodeUnknownSync(Schema.Struct({ agentId: Schema.String, actorId: Schema.String, connector: Schema.String }));
const cloud = ledger();
const keys = ["a", "b"];
const fallbackNow = new Map<string, number>();

async function dispatch(key: string, event: Event, rawSender: unknown) {
  const by = tracedOwner(sender(rawSender));
  const currentNow = fallbackNow.get(key) ?? 0;
  const done = await cloud.run(within((tx) => stepMailOperationState(tx, key, event, by, currentNow)));
  if (done.kind === "done") {
    if (done.value.slot.tag === "NoKind") fallbackNow.set(key, done.value.receipt.session.now);
    return "accepted" as const;
  }
  if (done.tag === "Rejected") return "refused" as const;
  throw new Error(`mail operation step failed with ${done.tag}`, { cause: done.error });
}

async function observe(key: string): Promise<Operation> {
  const currentNow = fallbackNow.get(key) ?? 0;
  const done = await cloud.run(within((tx) => readMailOperationState(tx, key, currentNow)));
  if (done.kind === "failed") throw new Error(`reading mail operation failed with ${done.tag}`, { cause: done.error });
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
