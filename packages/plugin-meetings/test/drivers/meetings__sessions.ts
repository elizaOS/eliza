// spec/meetings/sessions.md, "Story: Enforce single-bot attendance, capture policy, and monotonic session lifecycle"
import type { Driver } from "../../gen/meetings__sessions.conformance.ts"
import type { Event, SessionSlot } from "../../gen/meetings__sessions.ts"
import { MeetingSessionMachineTracker } from "../../src/service.vibe"
import { meetingMachineDriver } from "../meeting-driver.ts"

export const driver: Driver = meetingMachineDriver<SessionSlot, Event>(() => new MeetingSessionMachineTracker())
export const options = { keys: ["a", "b"] }
