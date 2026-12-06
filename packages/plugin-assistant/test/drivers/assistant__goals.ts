// spec/assistant/goals.md, "Story: Keep my goals and check in on them when I asked"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__goals.conformance.ts"
import type { Goal } from "../../gen/assistant__goals.ts"
import { goalStateOf, goalStep } from "../../src/goals.vibe"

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

export const driver: Driver<Goal> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(goalStep(key, event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(goalStateOf(key))
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<Goal> = { keys: ["goal-a", "goal-b"] }
