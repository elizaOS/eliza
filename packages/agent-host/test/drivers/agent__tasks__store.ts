// spec/agent/tasks/store.md, "Story: Refuse task storage when custody cannot be verified"; spec/agent/tasks/store.md, "Story: Keep records a build cannot read"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/agent__tasks__store.conformance.ts";
import type { Receipt, TaskStore } from "../../gen/agent__tasks__store.ts";
import { openTaskStoreCustody } from "../../src/tasks/store.vibe";
import { keyedOutputStore, stepSyncOutput } from "../support/driver-harness.ts";
import { tracedTaskAccount } from "../support/traced-owner.auth.ts";

const store = keyedOutputStore<Effect.Success<ReturnType<typeof openTaskStoreCustody>>, Receipt>(() => Effect.runSync(openTaskStoreCustody()));

function asAccount(raw: unknown): string {
  if (typeof raw !== "string") throw new TypeError("Invalid task store sender");
  return raw;
}

export const driver: Driver<TaskStore> = {
  reset: store.reset,
  dispatch: (key, event, by) => {
    const entry = store.forKey(key);
    return stepSyncOutput(entry, entry.target.send(event, tracedTaskAccount(asAccount(by))));
  },
  observe: (key) => Effect.runSync(store.forKey(key).target.get()),
  observeOutput: store.observeOutput,
};

export const options: Options<TaskStore> = { keys: ["a", "b"] };
