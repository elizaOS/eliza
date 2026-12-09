// spec/workflow/screen/automations.md, "Story: See my automations"
import type { Driver } from "../../gen/workflow__screen__automations.conformance.ts";
import { WorkflowsAutomations, automationsJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-automations", WorkflowsAutomations, automationsJob);

export const options = { keys: ["a", "b"] };
