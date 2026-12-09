// spec/imessage/index.md, "Story: Resume native Messages polling after a recoverable row failure"
import type { Driver } from "../../gen/imessage.conformance.ts"
import type { Event, IMessageCursor } from "../../gen/imessage.ts"
import { NativeCursorTracker } from "../../src/service.vibe"
import { trackerDriver } from "../tracker-driver.ts"

export const driver: Driver = trackerDriver<IMessageCursor, Event>(new NativeCursorTracker())
export const options = { keys: ["a", "b"] }
