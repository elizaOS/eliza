// spec/x/engagement.md, "Pagination tracks seen cursors and refuses cycles while engagement barriers prevent duplicate writes"
import type { Driver } from "../../gen/x__engagement.conformance.ts"
import type { Event, XEngagementState } from "../../gen/x__engagement.ts"
import { XEngagementController } from "../../src/loops.vibe"

let controller = new XEngagementController()

export const driver: Driver = {
  reset() {
    controller = new XEngagementController()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = controller.step(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<XEngagementState> {
    return Promise.resolve(controller.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
