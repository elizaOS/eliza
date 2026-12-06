// spec/agent/host/process.md, "Story: Boot from a launch and serve only when ready"; spec/agent/host/process.md, "Story: Tell the host whether the agent can answer"; spec/agent/host/process.md, "Story: Stop on a signal and exit with an honest code"
import type { Driver, Options } from "../../gen/agent__host__process.conformance.ts";
import type { AgentProcess } from "../../gen/agent__host__process.ts";
import { openProcessLifecycle } from "../../src/host/process.vibe";
import { syncMachineDriver } from "../support/driver-harness.ts";

export const driver: Driver<AgentProcess> = syncMachineDriver(openProcessLifecycle);
export const options: Options<AgentProcess> = { keys: ["a", "b"] };
