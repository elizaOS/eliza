// spec/imessage/context.md, "Story: Keep iMessage provider context windows bounded and deduplicated"
import type { Driver } from "../../gen/imessage__context.conformance.ts"
import type { ContextWindow, Event } from "../../gen/imessage__context.ts"
import { ContextWindowTracker } from "../../src/service.vibe"

const tracker = new ContextWindowTracker()

export const driver: Driver = {
  reset() {
    tracker.reset()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.dispatch(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<ContextWindow> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
