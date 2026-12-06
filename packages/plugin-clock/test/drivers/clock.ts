// spec/clock/index.md, "Story: Move between Clock tabs and sheets"; spec/clock/index.md, "Story: Hear and prioritize ringing alerts"
import { Effect, Exit, ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/clock.conformance.ts"
import type { ClockView } from "../../gen/clock.ts"
import { ScreenMachine } from "@elizaos/plugin-clock-client"

const makeRuntime = () => ManagedRuntime.make(ScreenMachine.machine())
type ScreenRuntime = ReturnType<typeof makeRuntime>

const runtimes = new Map<string, ScreenRuntime>()

function runtimeFor(key: string): ScreenRuntime {
  const found = runtimes.get(key)
  if (found !== undefined) return found
  const made = makeRuntime()
  runtimes.set(key, made)
  return made
}

export const driver: Driver<ClockView> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const exit = await runtimeFor(key).runPromiseExit(
      Effect.gen(function* () {
        const machine = yield* ScreenMachine.Machine
        return yield* machine.send(event)
      }),
    )
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(
      Effect.gen(function* () {
        const machine = yield* ScreenMachine.Machine
        return yield* machine.get()
      }),
    )
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<ClockView> = { keys: ["phone-a", "phone-b"] }
