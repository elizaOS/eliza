// spec/meetings/sessions.md, "Story: Enforce single-bot attendance, capture policy, and monotonic session lifecycle"
import type { Driver } from "../../gen/meetings__sessions.conformance.ts"
import type { Event, SessionSlot } from "../../gen/meetings__sessions.ts"
import { MeetingSessionMachineTracker } from "../../src/service.vibe"

let tracker = new MeetingSessionMachineTracker()

export const driver: Driver = {
  reset() {
    tracker = new MeetingSessionMachineTracker()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<SessionSlot> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
