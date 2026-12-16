// spec/agent/tasks/index.md, "Story: Run one task operation without losing or repeating its effect"; spec/agent/tasks/index.md, "Story: Finish a task and wait for its actuator to let go"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__tasks.conformance.ts";
import type { TaskHost } from "../../gen/agent__tasks.ts";
import type { Owner } from "../../gen/core__interactiveTask.ts";
import { openTaskHostCustody } from "../../src/tasks/host.vibe";
import { tracedTaskOwner } from "../support/traced-owner.auth.ts";

type Custody = Effect.Success<ReturnType<typeof openTaskHostCustody>>;

const held = new Map<string, Custody>();

const heldFor = (key: string): Custody => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = Effect.runSync(openTaskHostCustody());
  held.set(key, made);
  return made;
};

function asOwner(raw: unknown): Owner {
  if (typeof raw !== "object" || raw === null) throw new TypeError("Missing task host sender");
  if (!("agentId" in raw) || !("actorId" in raw) || !("connector" in raw)) throw new TypeError("Invalid task host sender");
  if (typeof raw.agentId !== "string" || typeof raw.actorId !== "string" || typeof raw.connector !== "string") {
    throw new TypeError("Invalid task host sender fields");
  }
  return { agentId: raw.agentId, actorId: raw.actorId, connector: raw.connector };
}

export const driver: Driver<TaskHost> = {
  reset: () => { held.clear(); },
  dispatch: (key, event, by) => {
    const outcome = Effect.runSync(Effect.result(heldFor(key).send(event, tracedTaskOwner(asOwner(by)))));
    return Result.isSuccess(outcome) ? "accepted" : "refused";
  },
  observe: (key) => Effect.runSync(heldFor(key).get()),
};

export const options: Options<TaskHost> = { keys: ["a", "b"] };
