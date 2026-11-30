// spec/cloud/services/google/connection.md, "Story: Connect my Google account with the access I chose"; spec/cloud/services/google/connection.md, "Story: Disconnect it"
import type { Driver, Options } from "../../gen/cloud__services__google__connection.conformance.ts";
import type { Connection, Event } from "../../gen/cloud__services__google__connection.ts";
import { connectionColumns, connectionRows } from "../../src/services/google/grant-access.vibe";
import { loadRow, stepRow } from "../../src/store/rows.vibe";
import { identityDriverLedger, within } from "../support/ledger.ts";

const cloud = identityDriverLedger();
const keys = ["a", "b"];
const connectionId = (key: string) => `conn-${key}`;

async function dispatch(key: string, event: Event): Promise<"accepted" | "refused"> {
  const done = await cloud.run(within((tx) => stepRow(
    tx,
    connectionRows,
    connectionId(key),
    { event, at: 0 },
    connectionColumns({
      organization_id: `org-${key}`,
      user_id: cloud.person(key),
      subject: `subject-${key}`,
      email: `${key}@example.test`,
      linked_at: 0,
    }),
  )));
  if (done.kind === "done") return "accepted";
  if (done.tag === "Rejected") return "refused";
  throw new Error(`the Google connection store failed with ${done.tag}`, { cause: done.error });
}

async function observe(key: string): Promise<Connection> {
  const done = await cloud.run(within((tx) => loadRow(tx, connectionRows, connectionId(key), false)));
  if (done.kind === "failed") throw new Error(`reading the Google connection failed with ${done.tag}`, { cause: done.error });
  return done.value.state;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    await cloud.resetPeople(keys);
    await cloud.sql("TRUNCATE google_connections");
  },
  dispatch,
  observe,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys, walks: 20, steps: 25 };
