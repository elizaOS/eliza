// spec/x/auth.md, "Only one OAuth2 refresh runs at a time and account rotation advances the session epoch"
import type { Driver } from "../../gen/x__auth.conformance.ts"
import type { Event, XAuthState } from "../../gen/x__auth.ts"
import { XAuthMachineController } from "../../src/auth.vibe"
import { xControllerDriver } from "../controller-driver.ts"

export const driver: Driver = xControllerDriver<XAuthState, Event>(() => new XAuthMachineController())
export const options = { keys: ["a", "b"] }
