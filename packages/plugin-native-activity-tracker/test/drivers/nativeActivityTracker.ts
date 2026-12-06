// spec/nativeActivityTracker/index.md, "Story: Observe my desktop activity while my collector is running"; spec/nativeActivityTracker/index.md, "Only the current process can close the collector"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeActivityTracker.conformance.ts"
import type { CollectorState, Event } from "../../gen/nativeActivityTracker.ts"
import {
  activityCollectorMachine,
  currentCollectorState,
  observeActivityCollectorExit,
  receiveCollectorEvent,
  startActivityCollector,
  stopActivityCollector,
} from "../../src/index.vibe"

function makeRuntime() {
  return ManagedRuntime.make(activityCollectorMachine())
}

const collectors = new Map<string, ReturnType<typeof makeRuntime>>()

function collectorOf(key: string) {
  const existing = collectors.get(key)
  if (existing !== undefined) return existing
  const created = makeRuntime()
  collectors.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const runtime = collectorOf(key)
  try {
    switch (event.type) {
      case "startCollector":
        await runtime.runPromise(startActivityCollector(event.platform, event.binaryPresent))
        return "accepted"
      case "stopCollector":
        await runtime.runPromise(stopActivityCollector())
        return "accepted"
      case "observeCollectorExit":
        await runtime.runPromise(observeActivityCollectorExit(event.generation))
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

export const driver: Driver<CollectorState> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const runtime of collectors.values()) await runtime.dispose()
    collectors.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const runtime = collectorOf(key)
    try {
      await runtime.runPromise(receiveCollectorEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const runtime = collectorOf(key)
    return await runtime.runPromise(currentCollectorState())
  },
  async [Symbol.asyncDispose]() {
    for (const runtime of collectors.values()) await runtime.dispose()
    collectors.clear()
  },
}

export const options: Options<CollectorState> = { keys: ["a", "b"] }
