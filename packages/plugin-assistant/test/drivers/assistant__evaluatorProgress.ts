// spec/assistant/evaluatorProgress.md, "Story: Resume validated output without redoing its inference"; spec/assistant/evaluatorProgress.md, "Story: Retire stale evidence with a recoverable audit record"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__evaluatorProgress.conformance.ts"
import type { EvaluatorProgress } from "../../gen/assistant__evaluatorProgress.ts"
import { evaluatorProgressState, evaluatorProgressStep, type ProgressScope } from "../../src/evaluators/progress.vibe"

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

const scopeFor = (key: string): ProgressScope => ({
  agentId: "agent",
  roomId: `room-${key}`,
  entityId: "owner",
  evaluator: "progress",
  schemaVersion: 1,
})

export const driver: Driver<EvaluatorProgress> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(evaluatorProgressStep(scopeFor(key), event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(evaluatorProgressState(scopeFor(key)))
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<EvaluatorProgress> = { keys: ["progress-a", "progress-b"] }
