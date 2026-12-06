// spec/meetings/streams.md, "Story: Buffer per-speaker audio with LocalAgreement confirmation, hard-cap flushes, and generation isolation"
import type { Driver } from "../../gen/meetings__streams.conformance.ts"
import type { Event, SpeakerStream } from "../../gen/meetings__streams.ts"
import { SpeakerStreamMachineTracker } from "../../src/pipeline.vibe"

let tracker = new SpeakerStreamMachineTracker()

export const driver: Driver = {
  reset() {
    tracker = new SpeakerStreamMachineTracker()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = tracker.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<SpeakerStream> {
    return Promise.resolve(tracker.getState(key))
  },
}

export const options = { keys: ["a", "b"] }
