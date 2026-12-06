// spec/workflow/screen/approvals.md, "Story: Answer a run's approval on the phone"
import type { Driver } from "../../gen/workflow__screen__approvals.conformance.ts";
import { WorkflowsApprovals, approvalsJob } from "../../src/index.vibe";
import { screenDriver } from "../support/screen-driver.ts";

export const driver: Driver & AsyncDisposable = screenDriver("screen-approvals", WorkflowsApprovals, approvalsJob);

export const options = { keys: ["a", "b"] };
