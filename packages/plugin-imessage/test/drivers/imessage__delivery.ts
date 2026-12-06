// spec/imessage/delivery.md, "Story: Stage outbound attachments before sending and preserve partial-delivery receipts"
import type { Driver } from "../../gen/imessage__delivery.conformance.ts"
import type { DeliveryJob, Event } from "../../gen/imessage__delivery.ts"
import { DeliveryJobTracker } from "../../src/delivery.vibe"

const tracker = new DeliveryJobTracker()

export const driver: Driver = {
  reset() {
    tracker.reset()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.dispatch(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<DeliveryJob> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
