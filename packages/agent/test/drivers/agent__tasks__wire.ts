// spec/agent/tasks/wire.md, "Story: Stop a task even before its creation reply arrives"; spec/agent/tasks/wire.md, "A view shows six public fields of the held task, or null"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__tasks__wire.conformance.ts";
import type { TaskClient } from "../../gen/agent__tasks__wire.ts";
import { advanceTask, openTaskSession, taskState, type TaskLifecycleMessages, type TaskSession } from "../../src/client/task-lifecycle.vibe";

const unreachable = () => Promise.reject(new Error("NoRoute"));
const messages: TaskLifecycleMessages = { start: "start", pause: "pause", resume: "resume", cancel: "cancel" };

const held = new Map<string, TaskSession>();

const heldFor = (key: string): TaskSession => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = openTaskSession({ request: unreachable, changed: () => undefined, messages });
  held.set(key, made);
  return made;
};

export const driver: Driver<TaskClient> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => {
    const outcome = Effect.runSync(Effect.result(advanceTask(heldFor(key), event)));
    return Result.isSuccess(outcome) ? "accepted" : "refused";
  },
  observe: (key) => Effect.runSync(taskState(heldFor(key))),
};

export const options: Options<TaskClient> = { keys: ["a", "b"] };
