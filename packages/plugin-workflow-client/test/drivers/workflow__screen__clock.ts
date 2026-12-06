// spec/workflow/screen/clock.md, "Story: Describe an alarm for Clock"
import type { Driver } from "../../gen/workflow__screen__clock.conformance.ts";
import { WorkflowsClock, clockJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-clock", WorkflowsClock, clockJob);

export const options = { keys: ["a", "b"] };
