// spec/imessage/index.md, "Story: Resume native Messages polling after a recoverable row failure"
import type { Driver } from "../../gen/imessage.conformance.ts"
import type { Event, IMessageCursor } from "../../gen/imessage.ts"
import { NativeCursorTracker } from "../../src/service.vibe"

const tracker = new NativeCursorTracker()

export const driver: Driver = {
  reset() {
    tracker.reset()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.dispatch(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<IMessageCursor> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
