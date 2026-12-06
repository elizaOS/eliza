// spec/meetings/import.md, "Story: Enforce byte limits, atomic validation before media persistence, and bounded transcript windows"
import type { Driver } from "../../gen/meetings__import.conformance.ts"
import type { CloudImportJob, Event } from "../../gen/meetings__import.ts"
import { CloudImportTracker } from "../../src/zoom-import.vibe"

let tracker = new CloudImportTracker()

export const driver: Driver = {
  reset() {
    tracker = new CloudImportTracker()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<CloudImportJob> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
