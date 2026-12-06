// spec/meetings/disclosure.md, "Story: Enforce fail-closed transcript disclosure on session reads"
import type { Driver } from "../../gen/meetings__disclosure.conformance.ts"
import type { DisclosureAudit, Event } from "../../gen/meetings__disclosure.ts"
import { DisclosureAuditTracker } from "../../src/disclosure.vibe"
import { meetingMachineDriver } from "../meeting-driver.ts"

export const driver: Driver = meetingMachineDriver<DisclosureAudit, Event>(() => new DisclosureAuditTracker())
export const options = { keys: ["a", "b"] }
