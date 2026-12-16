import { Schema, type Effect } from "effect";
import type { Tx } from "../../src/store/connection.vibe";
import { loadRow, type MachineRows } from "../../src/store/rows.vibe";
import { identityDriverLedger, ledger, mustSettled, within } from "../support/ledger.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

export const defaultDriverKeys = ["a", "b"] as const;

const decodeSender = Schema.decodeUnknownSync(
  Schema.Struct({ agentId: Schema.String, actorId: Schema.String, connector: Schema.String }),
);

export function createGoogleWriteDriver<Ev, State, StepOut>(config: {
  readonly label: string;
  readonly step: (tx: Tx, key: string, event: Ev, by: ReturnType<typeof tracedOwner>, now: number) => Effect.Effect<StepOut, unknown>;
  readonly read: (tx: Tx, key: string, now: number) => Effect.Effect<State, unknown>;
  readonly idleNow: (value: StepOut) => number | undefined;
}) {
  const cloud = ledger();
  const fallbackNow = new Map<string, number>();

  async function dispatch(key: string, event: Ev, rawSender: unknown): Promise<"accepted" | "refused"> {
    const by = tracedOwner(decodeSender(rawSender));
    const currentNow = fallbackNow.get(key) ?? 0;
    const done = await cloud.run(within((tx) => config.step(tx, key, event, by, currentNow)));
    if (done.kind === "done") {
      const nextNow = config.idleNow(done.value);
      if (nextNow !== undefined) fallbackNow.set(key, nextNow);
      return "accepted";
    }
    if (done.tag === "Rejected") return "refused";
    throw new Error(`${config.label} step failed with ${done.tag}`, { cause: done.error });
  }

  async function observe(key: string): Promise<State> {
    const currentNow = fallbackNow.get(key) ?? 0;
    const done = await cloud.run(within((tx) => config.read(tx, key, currentNow)));
    return mustSettled(`reading ${config.label}`, done);
  }

  return {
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
}

export function createIdentityRowDriver<Ev, State, Input, Out, Refused, Corrupt, StepOut>(config: {
  readonly label: string;
  readonly rows: MachineRows<State, Input, Out, Refused, Corrupt>;
  readonly rowKey: (key: string, cloud: ReturnType<typeof identityDriverLedger>) => string;
  readonly step: (tx: Tx, key: string, event: Ev, cloud: ReturnType<typeof identityDriverLedger>) => Effect.Effect<StepOut, unknown>;
  readonly output: (value: StepOut) => unknown;
  readonly reset: (cloud: ReturnType<typeof identityDriverLedger>, keys: ReadonlyArray<string>) => Promise<void>;
}) {
  const cloud = identityDriverLedger();
  const keys = [...defaultDriverKeys];

  async function dispatch(key: string, event: Ev) {
    return cloud.dispatch(key, within((tx) => config.step(tx, key, event, cloud)), config.output);
  }

  async function observe(key: string): Promise<State> {
    const done = await cloud.run(within((tx) => loadRow(tx, config.rows, config.rowKey(key, cloud), false)));
    return mustSettled(`reading the ${config.label}`, done).state;
  }

  return {
    driver: {
      reset: () => config.reset(cloud, keys),
      dispatch,
      observe,
      observeOutput: cloud.observeOutput,
      [Symbol.asyncDispose]: () => cloud.dispose(),
    },
    options: { keys },
  };
}
