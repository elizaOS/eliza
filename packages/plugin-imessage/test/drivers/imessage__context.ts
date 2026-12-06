// spec/imessage/context.md, "Story: Keep iMessage provider context windows bounded and deduplicated"
import type { Driver } from "../../gen/imessage__context.conformance.ts"
import type { ContextWindow, Event } from "../../gen/imessage__context.ts"
import { ContextWindowTracker } from "../../src/service.vibe"
import { trackerDriver } from "../tracker-driver.ts"

export const driver: Driver = trackerDriver<ContextWindow, Event>(new ContextWindowTracker())
export const options = { keys: ["a", "b"] }
