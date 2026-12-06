// spec/x/threads.md, "A thread reserves the quote URL budget on its first post and tracks exact remaining weighted text"
import type { Driver } from "../../gen/x__threads.conformance.ts"
import type { Event, XThreadState } from "../../gen/x__threads.ts"
import { XThreadController } from "../../src/loops.vibe"

let controller = new XThreadController()

export const driver: Driver = {
  reset() {
    controller = new XThreadController()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = controller.step(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<XThreadState> {
    return Promise.resolve(controller.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
