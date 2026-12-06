// spec/agent/plugins/profile.md, "Story: Load only the plugins my product lists"; spec/agent/plugins/profile.md, "Story: Swap a listed plugin's code while the agent runs"
import { Effect, Result } from "effect";
import type { Driver, Options } from "../../gen/agent__plugins__profile.conformance.ts";
import type { PluginPlan } from "../../gen/agent__plugins__profile.ts";
import { openPluginPlan } from "../../src/host/compose.vibe";

type Plan = Effect.Success<ReturnType<typeof openPluginPlan>>;

const held = new Map<string, Plan>();

const heldFor = (key: string): Plan => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = Effect.runSync(openPluginPlan());
  held.set(key, made);
  return made;
};

export const driver: Driver<PluginPlan> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => {
    const outcome = Effect.runSync(Effect.result(heldFor(key).send(event)));
    return Result.isSuccess(outcome) ? "accepted" : "refused";
  },
  observe: (key) => Effect.runSync(heldFor(key).get()),
};

export const options: Options<PluginPlan> = { keys: ["a", "b"] };
