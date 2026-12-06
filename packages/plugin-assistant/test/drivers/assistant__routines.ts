// spec/assistant/routines.md, "Story: Keep my habits on their cadence"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__routines.conformance.ts"
import type { Routines } from "../../gen/assistant__routines.ts"
import { routineStateOf, routineStep } from "../../src/routines.vibe"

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

export const driver: Driver<Routines> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(routineStep(key, event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(routineStateOf(key))
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<Routines> = { keys: ["routine-a", "routine-b"] }
