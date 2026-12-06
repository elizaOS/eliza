// spec/x/engagement.md, "Pagination tracks seen cursors and refuses cycles while engagement barriers prevent duplicate writes"
import type { Driver } from "../../gen/x__engagement.conformance.ts"
import type { Event, XEngagementState } from "../../gen/x__engagement.ts"
import { XEngagementController } from "../../src/loops.vibe"
import { xControllerDriver } from "../controller-driver.ts"

export const driver: Driver = xControllerDriver<XEngagementState, Event>(() => new XEngagementController())
export const options = { keys: ["a", "b"] }
