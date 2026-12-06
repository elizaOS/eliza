// spec/x/threads.md, "A thread reserves the quote URL budget on its first post and tracks exact remaining weighted text"
import type { Driver } from "../../gen/x__threads.conformance.ts"
import type { Event, XThreadState } from "../../gen/x__threads.ts"
import { XThreadController } from "../../src/loops.vibe"
import { xControllerDriver } from "../controller-driver.ts"

export const driver: Driver = xControllerDriver<XThreadState, Event>(() => new XThreadController())
export const options = { keys: ["a", "b"] }
