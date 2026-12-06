// spec/clock/stopwatch.md, "Story: Time laps with the stopwatch"
import { Effect, Exit, Layer, ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/clock__stopwatch.conformance.ts"
import type { Stopwatch } from "../../gen/clock__stopwatch.ts"
import { StopwatchMachine } from "@elizaos/plugin-clock-client"

const makeRuntime = (key: string) =>
  ManagedRuntime.make(Layer.provide(StopwatchMachine.stored(`stopwatch:${key}`), KeyValueStore.layerMemory))
type StopwatchRuntime = ReturnType<typeof makeRuntime>

const runtimes = new Map<string, StopwatchRuntime>()

function runtimeFor(key: string): StopwatchRuntime {
  const found = runtimes.get(key)
  if (found !== undefined) return found
  const made = makeRuntime(key)
  runtimes.set(key, made)
  return made
}

export const driver: Driver<Stopwatch> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const exit = await runtimeFor(key).runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* StopwatchMachine.Machine
        return yield* machine.send(event)
      }),
    )
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(
      Effect.gen(function* () {
        const machine = yield* StopwatchMachine.Machine
        return yield* machine.get()
      }),
    )
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<Stopwatch> = { keys: ["sw-a", "sw-b"] }
