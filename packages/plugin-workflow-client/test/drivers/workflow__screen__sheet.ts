// spec/workflow/screen/sheet.md, "Story: See a workflow's history"
import type { Driver } from "../../gen/workflow__screen__sheet.conformance.ts";
import { WorkflowsSheet, sheetJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-sheet", WorkflowsSheet, sheetJob);

export const options = { keys: ["a", "b"] };
