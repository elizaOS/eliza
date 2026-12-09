// spec/agent/plugins/profile.md, "Story: Load only the plugins my product lists"; spec/agent/plugins/profile.md, "Story: Swap a listed plugin's code while the agent runs"
import type { Driver, Options } from "../../gen/agent__plugins__profile.conformance.ts";
import type { PluginPlan } from "../../gen/agent__plugins__profile.ts";
import { openPluginPlan } from "../../src/host/compose.vibe";
import { syncMachineDriver } from "../support/driver-harness.ts";

export const driver: Driver<PluginPlan> = syncMachineDriver(openPluginPlan);
export const options: Options<PluginPlan> = { keys: ["a", "b"] };
