// spec/workflow/screen/list.md, "Story: Find a workflow"
import type { Driver } from "../../gen/workflow__screen__list.conformance.ts";
import { WorkflowsList } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-list", WorkflowsList);

export const options = { keys: ["a", "b"] };
