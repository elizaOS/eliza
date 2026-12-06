// spec/agent/conversation/turns.md, "Story: Send one message and get one reply even when the request repeats"; spec/agent/conversation/turns.md, "Story: Remember what of a spoken reply was heard"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__conversation__turns.conformance.ts";
import type { TurnAnswer, Turns } from "../../gen/agent__conversation__turns.ts";
import { openTurnLifecycle } from "../../src/conversation/turns.vibe";

type TurnMachine = Effect.Success<ReturnType<typeof openTurnLifecycle>>;

interface Held {
  readonly machine: TurnMachine;
  out: readonly TurnAnswer[];
}

const held = new Map<string, Held>();

const heldFor = (key: string): Held => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made: Held = { machine: Effect.runSync(openTurnLifecycle()), out: [] };
  held.set(key, made);
  return made;
};

export const driver: Driver<Turns> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => {
    const entry = heldFor(key);
    const outcome = Effect.runSync(Effect.result(entry.machine.send(event)));
    if (Result.isFailure(outcome)) {
      entry.out = [];
      return "refused";
    }
    entry.out = outcome.success.out;
    return "accepted";
  },
  observe: (key) => Effect.runSync(heldFor(key).machine.get()),
  observeOutput: (key) => heldFor(key).out,
};

export const options: Options<Turns> = { keys: ["a", "b"] };
