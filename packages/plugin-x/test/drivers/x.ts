// spec/x/index.md, "X cursors compare complete decimal provider IDs and stay with the selected session"
import type { Driver } from "../../gen/x.conformance.ts"
import type { Event, XCaller, XCursor } from "../../gen/x.ts"
import { XCursorController } from "../../src/loops.vibe"
import * as From from "../../src/senders.auth.vibe"

let controller = new XCursorController()

export const driver: Driver = {
  reset() {
    controller = new XCursorController()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event, by: XCaller) {
    if (by !== "XAdapter") return Promise.resolve("refused")
    const res = controller.step(key, event, From.adapter)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<XCursor> {
    return Promise.resolve(controller.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
