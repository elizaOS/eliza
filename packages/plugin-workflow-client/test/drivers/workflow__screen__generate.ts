// spec/workflow/screen/generate.md, "Story: Have the agent draft a workflow"
import type { Driver } from "../../gen/workflow__screen__generate.conformance.ts";
import { WorkflowsGenerate, generateJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-generate", WorkflowsGenerate, generateJob);

export const options = { keys: ["a", "b"] };
