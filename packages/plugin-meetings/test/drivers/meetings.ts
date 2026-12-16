// spec/meetings/index.md, "Story: Join a meeting as a disclosed transcription guest"
import { Exit, ManagedRuntime } from "effect"
import { KeyValueStore } from "effect/persistence"
import type { Driver } from "../../gen/meetings.conformance.ts"
import type { Event, MeetingCapture } from "../../gen/meetings.ts"
import {
  dispatchMeetingCapture,
  readMeetingCapture,
  receiveMeetingCapture,
} from "../../src/index.vibe"

let storeRuntime = ManagedRuntime.make(KeyValueStore.layerMemory)

export const driver: Driver = {
  async reset() {
    await storeRuntime.dispose()
    storeRuntime = ManagedRuntime.make(KeyValueStore.layerMemory)
  },
  async dispatch(key: string, event: Event) {
    const exit = await storeRuntime.runPromiseExit(dispatchMeetingCapture(key, event))
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async receive(key: string, raw: unknown) {
    const exit = await storeRuntime.runPromiseExit(receiveMeetingCapture(key, raw))
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  observe(key: string): Promise<MeetingCapture> {
    return storeRuntime.runPromise(readMeetingCapture(key))
  },
}

export const options = { keys: ["a", "b"] }
