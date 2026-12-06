// spec/meetings/disclosure.md, "Story: Enforce fail-closed transcript disclosure on session reads"
import type { Driver } from "../../gen/meetings__disclosure.conformance.ts"
import type { DisclosureAudit, Event } from "../../gen/meetings__disclosure.ts"
import { DisclosureAuditTracker } from "../../src/disclosure.vibe"

let tracker = new DisclosureAuditTracker()

export const driver: Driver = {
  reset() {
    tracker = new DisclosureAuditTracker()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<DisclosureAudit> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
