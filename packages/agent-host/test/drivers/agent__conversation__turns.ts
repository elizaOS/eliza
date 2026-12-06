// spec/agent/conversation/turns.md, "Story: Send one message and get one reply even when the request repeats"; spec/agent/conversation/turns.md, "Story: Remember what of a spoken reply was heard"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/agent__conversation__turns.conformance.ts";
import type { TurnAnswer, Turns } from "../../gen/agent__conversation__turns.ts";
import { openTurnLifecycle } from "../../src/conversation/turns.vibe";
import { keyedOutputStore, stepSyncOutput } from "../support/driver-harness.ts";

const store = keyedOutputStore<Effect.Success<ReturnType<typeof openTurnLifecycle>>, TurnAnswer>(() => Effect.runSync(openTurnLifecycle()));

export const driver: Driver<Turns> = {
  reset: store.reset,
  dispatch: (key, event) => {
    const entry = store.forKey(key);
    return stepSyncOutput(entry, entry.target.send(event));
  },
  observe: (key) => Effect.runSync(store.forKey(key).target.get()),
  observeOutput: store.observeOutput,
};

export const options: Options<Turns> = { keys: ["a", "b"] };
