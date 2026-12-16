// spec/workflow/screen/builder.md, "Story: Write a workflow step by step"
import type { Driver } from "../../gen/workflow__screen__builder.conformance.ts";
import { WorkflowsBuilder, builderJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-builder", WorkflowsBuilder, builderJob);

export const options = { keys: ["a", "b"] };
