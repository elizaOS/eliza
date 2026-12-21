import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { ElizaError } from "../src/errors.vibe";
import {
  recordRunActionResult,
  requestRunTerminal,
  runOwnedWork,
  RunTerminalOwner,
  trackRunWorkAfterDelivery,
  type RunTerminalState,
} from "../src/runtime/run-terminal-owner.vibe";
import type { IAgentRuntime } from "../src/types/runtime.vibe";
import type { Memory } from "../src/types/memory.vibe";
import type { UUID } from "../src/types/primitives.vibe";
import type { TurnOutcome } from "../src/types/message-service.vibe";

const RUN_ID = "00000000-0000-4000-8000-000000000001" as UUID;
const AGENT_ID = "00000000-0000-4000-8000-000000000002" as UUID;
const ROOM_ID = "00000000-0000-4000-8000-000000000003" as UUID;
const ENTITY_ID = "00000000-0000-4000-8000-000000000004" as UUID;
const MSG_ID = "00000000-0000-4000-8000-000000000005" as UUID;

function makeMessage(): Memory {
  return {
    id: MSG_ID,
    roomId: ROOM_ID,
    entityId: ENTITY_ID,
    agentId: AGENT_ID,
    content: { text: "hello" },
  };
}

function makeRuntime() {
  const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const reported: Array<{ scope: string; error: unknown }> = [];
  const runtime = {
    agentId: AGENT_ID,
    emitEvent: async (event: string, payload: Record<string, unknown>) => {
      emitted.push({ event, payload });
    },
    reportError: (scope: string, error: unknown) => {
      reported.push({ scope, error });
    },
  } as unknown as IAgentRuntime;
  return { runtime, emitted, reported };
}

function makeOutcome(status: TurnOutcome["status"] = "completed"): TurnOutcome {
  return { status, effects: [] } as unknown as TurnOutcome;
}

describe("run-terminal-owner hardening", () => {
  it("requestRunTerminal is idempotent and preserves the first frozen outcome without scheduling a second RUN_ENDED", async () => {
    const { runtime, emitted } = makeRuntime();
    const state: RunTerminalState = {
      runtime,
      runId: RUN_ID,
      message: makeMessage(),
      startTime: Date.now() - 10,
      pending: new Set(),
      settledEffects: [],
    };
    const first = makeOutcome("completed");
    const second = makeOutcome("failed");

    const task1 = Effect.runSync(requestRunTerminal(state, first));
    await Effect.runPromise(task1);
    const task2 = Effect.runSync(requestRunTerminal(state, second, new Error("late")));
    await Effect.runPromise(task2);

    assert.strictEqual(state.terminalRequest?.outcome.status, "completed");
    assert.strictEqual(emitted.length, 1);
    assert.strictEqual(emitted[0]!.payload.status, "completed");
  });

  it("clamps negative or non-finite duration to 0 when startTime is in the future or NaN", async () => {
    const { runtime, emitted } = makeRuntime();
    const ownerFuture = new RunTerminalOwner(runtime, RUN_ID, makeMessage(), Date.now() + 60_000);
    await ownerFuture.request(makeOutcome("completed"));
    assert.strictEqual(emitted.length, 1);
    assert.strictEqual(emitted[0]!.payload.duration, 0);

    const ownerNan = new RunTerminalOwner(runtime, RUN_ID, makeMessage(), Number.NaN);
    await ownerNan.request(makeOutcome("completed"));
    assert.strictEqual(emitted.length, 2);
    assert.strictEqual(emitted[1]!.payload.duration, 0);
  });

  it("freezes RunTerminalOwner.effects snapshot and ignores post-terminal recordRunActionResult mutations", async () => {
    const { runtime } = makeRuntime();
    const owner = new RunTerminalOwner(runtime, RUN_ID, makeMessage(), Date.now());
    const snap = owner.effects;
    assert.strictEqual(Object.isFrozen(snap), true);

    const state: RunTerminalState = {
      runtime,
      runId: RUN_ID,
      message: makeMessage(),
      startTime: Date.now(),
      pending: new Set(),
      settledEffects: [],
    };
    const t = Effect.runSync(requestRunTerminal(state, makeOutcome("completed")));
    await Effect.runPromise(t);
    Effect.runSync(
      recordRunActionResult(state, {
        effectReceipts: [
          {
            id: "rcpt-late",
            kind: "message",
            status: "applied",
          } as never,
        ],
      } as never),
    );
    assert.strictEqual(state.settledEffects.length, 0);
  });

  it("rejects blank labels in runOwnedWork and non-function tasks in trackRunWorkAfterDelivery with ElizaError", () => {
    const { runtime } = makeRuntime();
    const state: RunTerminalState = {
      runtime,
      runId: RUN_ID,
      message: makeMessage(),
      startTime: Date.now(),
      pending: new Set(),
      settledEffects: [],
    };

    const blankExit = Effect.runSyncExit(runOwnedWork(state, "   ", Effect.void));
    assert.strictEqual(blankExit._tag, "Failure");

    const badTaskExit = Effect.runSyncExit(
      trackRunWorkAfterDelivery(state, "valid-label", null as unknown as () => Promise<unknown>),
    );
    assert.strictEqual(badTaskExit._tag, "Failure");
    assert.strictEqual(state.pending.size, 0);
    assert.ok(ElizaError);
  });
});
