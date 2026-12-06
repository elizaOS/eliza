// spec/assistant/scheduledDossiers.md, "Story: Prepare my day once, after I am up"
import { ManagedRuntime } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/assistant__scheduledDossiers.conformance.ts"
import type { DossierSnapshot } from "../../gen/assistant__scheduledDossiers.ts"
import { dossierState, dossierStep } from "../../src/dossier.vibe"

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

export const driver: Driver<DossierSnapshot> & AsyncDisposable = {
  async reset() {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  },
  async dispatch(key, event) {
    const next = await runtimeFor(key).runPromise(dossierStep(key, event))
    return next === undefined ? "refused" : "accepted"
  },
  async observe(key) {
    return await runtimeFor(key).runPromise(dossierState(key))
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<DossierSnapshot> = { keys: ["dossier-a", "dossier-b"] }
