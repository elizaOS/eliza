// spec/imessage/delivery.md, "Story: Stage outbound attachments before sending and preserve partial-delivery receipts"
import type { Driver } from "../../gen/imessage__delivery.conformance.ts"
import type { DeliveryJob, Event } from "../../gen/imessage__delivery.ts"
import { DeliveryJobTracker } from "../../src/delivery.vibe"
import { trackerDriver } from "../tracker-driver.ts"

export const driver: Driver = trackerDriver<DeliveryJob, Event>(new DeliveryJobTracker())
export const options = { keys: ["a", "b"] }
