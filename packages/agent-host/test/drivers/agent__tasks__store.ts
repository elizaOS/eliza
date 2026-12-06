// spec/agent/tasks/store.md, "Story: Refuse task storage when custody cannot be verified"; spec/agent/tasks/store.md, "Story: Keep records a build cannot read"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__tasks__store.conformance.ts";
import type { Receipt, TaskStore } from "../../gen/agent__tasks__store.ts";
import { openTaskStoreCustody } from "../../src/tasks/store.vibe";
import { tracedTaskAccount } from "../support/traced-owner.auth.ts";

type Custody = Effect.Success<ReturnType<typeof openTaskStoreCustody>>;

interface Held {
  readonly custody: Custody;
  out: readonly Receipt[];
}

const held = new Map<string, Held>();

const heldFor = (key: string): Held => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made: Held = { custody: Effect.runSync(openTaskStoreCustody()), out: [] };
  held.set(key, made);
  return made;
};

function asAccount(raw: unknown): string {
  if (typeof raw !== "string") throw new TypeError("Invalid task store sender");
  return raw;
}

export const driver: Driver<TaskStore> = {
  reset: () => { held.clear(); },
  dispatch: (key, event, by) => {
    const entry = heldFor(key);
    const outcome = Effect.runSync(Effect.result(entry.custody.send(event, tracedTaskAccount(asAccount(by)))));
    if (Result.isFailure(outcome)) {
      entry.out = [];
      return "refused";
    }
    entry.out = outcome.success.out;
    return "accepted";
  },
  observe: (key) => Effect.runSync(heldFor(key).custody.get()),
  observeOutput: (key) => heldFor(key).out,
};

export const options: Options<TaskStore> = { keys: ["a", "b"] };
