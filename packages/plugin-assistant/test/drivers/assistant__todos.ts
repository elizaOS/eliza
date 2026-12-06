// spec/assistant/todos.md, "Story: Keep my to-do list as I asked, once"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__todos.conformance.ts"
import type { Todos } from "../../gen/assistant__todos.ts"
import { todosState, todosStep } from "../../src/todos.vibe"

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

export const driver: Driver<Todos> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(todosStep(event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(todosState())
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<Todos> = { keys: ["todos-a", "todos-b"] }
