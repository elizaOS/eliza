// spec/meetings/streams.md, "Story: Buffer per-speaker audio with LocalAgreement confirmation, hard-cap flushes, and generation isolation"
import type { Driver } from "../../gen/meetings__streams.conformance.ts"
import type { Event, SpeakerStream } from "../../gen/meetings__streams.ts"
import { SpeakerStreamMachineTracker } from "../../src/pipeline.vibe"
import { meetingMachineDriver } from "../meeting-driver.ts"

export const driver: Driver = meetingMachineDriver<SpeakerStream, Event>(() => new SpeakerStreamMachineTracker())
export const options = { keys: ["a", "b"] }
