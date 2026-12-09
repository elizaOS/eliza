// spec/workflow/screen/index.md, "Story: Open a workflow"
import type { Driver } from "../../gen/workflow__screen.conformance.ts";
import { WorkflowsScreen, workflowJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen", WorkflowsScreen, workflowJob);

export const options = { keys: ["a", "b"] };
