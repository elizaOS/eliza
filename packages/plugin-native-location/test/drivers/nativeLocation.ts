// spec/nativeLocation/index.md, "Story: Use a fresh device location and stop updates when I close the view"; spec/nativeLocation/index.md, "A watch reports under the identifier it acquired until that watch is cleared"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeLocation.conformance.ts"
import type { Event, LocationWatch } from "../../gen/nativeLocation.ts"
import {
  clearLocationWatch,
  currentLocationWatch,
  locationWatchMachine,
  receiveLocationWatchEvent,
  registerLocationWatch,
} from "../../src/index.vibe"

function makeRuntime() {
  return ManagedRuntime.make(locationWatchMachine())
}

const watches = new Map<string, ReturnType<typeof makeRuntime>>()

function watchOf(key: string) {
  const existing = watches.get(key)
  if (existing !== undefined) return existing
  const created = makeRuntime()
  watches.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const runtime = watchOf(key)
  try {
    switch (event.type) {
      case "registerWatch":
        await runtime.runPromise(registerLocationWatch(event.watchId, event.grant))
        return "accepted"
      case "clearWatch":
        await runtime.runPromise(clearLocationWatch(event.watchId))
        return "accepted"
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  } catch {
    return "refused"
  }
}

export const driver: Driver<LocationWatch> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const runtime of watches.values()) await runtime.dispose()
    watches.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const runtime = watchOf(key)
    try {
      await runtime.runPromise(receiveLocationWatchEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const runtime = watchOf(key)
    return await runtime.runPromise(currentLocationWatch())
  },
  async [Symbol.asyncDispose]() {
    for (const runtime of watches.values()) await runtime.dispose()
    watches.clear()
  },
}

export const options: Options<LocationWatch> = { keys: ["a", "b"] }
