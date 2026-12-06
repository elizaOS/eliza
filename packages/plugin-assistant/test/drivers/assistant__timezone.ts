// spec/assistant/timezone.md, "Story: Run my day on my own clock"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__timezone.conformance.ts"
import type { OwnerTimezone } from "../../gen/assistant__timezone.ts"
import { timezoneState, timezoneStep } from "../../src/timezone.vibe"

const makeRuntime = () => ManagedRuntime.make(KeyValueStore.layerMemory)
type StoreRuntime = ReturnType<typeof makeRuntime>

const runtimes = new Map<string, StoreRuntime>()

const runtimeFor = (key: string): StoreRuntime => {
  const found = runtimes.get(key)
  if (found !== undefined) return found
  const made = makeRuntime()
  runtimes.set(key, made)
  return made
}

export const driver: Driver<OwnerTimezone> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(timezoneStep(key, event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(timezoneState(key))
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<OwnerTimezone> = { keys: ["tz-a", "tz-b"] }
