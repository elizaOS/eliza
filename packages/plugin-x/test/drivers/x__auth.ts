// spec/x/auth.md, "Only one OAuth2 refresh runs at a time and account rotation advances the session epoch"
import type { Driver } from "../../gen/x__auth.conformance.ts"
import type { Event, XAuthState } from "../../gen/x__auth.ts"
import { XAuthMachineController } from "../../src/auth.vibe"

let controller = new XAuthMachineController()

export const driver: Driver = {
  reset() {
    controller = new XAuthMachineController()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = controller.step(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<XAuthState> {
    return Promise.resolve(controller.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
