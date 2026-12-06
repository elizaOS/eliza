// spec/workflow/screen/runs.md, "Story: See how a workflow ran"
import type { Driver } from "../../gen/workflow__screen__runs.conformance.ts";
import { WorkflowsRuns, runsJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-runs", WorkflowsRuns, runsJob);

export const options = { keys: ["a", "b"] };
