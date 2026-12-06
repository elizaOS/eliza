// spec/agent/host/process.md, "Story: Boot from a launch and serve only when ready"; spec/agent/host/process.md, "Story: Tell the host whether the agent can answer"; spec/agent/host/process.md, "Story: Stop on a signal and exit with an honest code"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__host__process.conformance.ts";
import type { AgentProcess } from "../../gen/agent__host__process.ts";
import { openProcessLifecycle } from "../../src/host/process.vibe";

type Lifecycle = Effect.Success<ReturnType<typeof openProcessLifecycle>>;

const held = new Map<string, Lifecycle>();

const heldFor = (key: string): Lifecycle => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = Effect.runSync(openProcessLifecycle());
  held.set(key, made);
  return made;
};

export const driver: Driver<AgentProcess> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => {
    const outcome = Effect.runSync(Effect.result(heldFor(key).send(event)));
    return Result.isSuccess(outcome) ? "accepted" : "refused";
  },
  observe: (key) => Effect.runSync(heldFor(key).get()),
};

export const options: Options<AgentProcess> = { keys: ["a", "b"] };
