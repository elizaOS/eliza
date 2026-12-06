// spec/clock/timers.md, "Story: Run multiple countdown timers"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/clock__timers.conformance.ts"
import type { Timers } from "../../gen/clock__timers.ts"
import { openClockStores } from "../../src/keeper.vibe"
import { memoryFileSystem } from "../support/memory-fs.ts"

type Stores = Effect.Success<ReturnType<typeof openClockStores>>

interface Kept {
  readonly dir: string
  readonly fs: ReturnType<typeof memoryFileSystem>
  stores: Stores
}

const kept = new Map<string, Kept>()

async function entryFor(key: string): Promise<Kept> {
  const found = kept.get(key)
  if (found !== undefined) return found
  const fs = memoryFileSystem()
  const dir = `/clock/${key}`
  const stores = await Effect.runPromise(Effect.provide(openClockStores(dir, 0), fs.layer))
  const made: Kept = { dir, fs, stores }
  kept.set(key, made)
  return made
}

export const driver: Driver<Timers> = {
  reset() {
    for (const entry of kept.values()) entry.fs.clear()
    kept.clear()
  },
  async dispatch(key, event) {
    const entry = await entryFor(key)
    if (event.type === "reopen") {
      entry.stores = await Effect.runPromise(Effect.provide(openClockStores(entry.dir, event.now), entry.fs.layer))
    }
    const exit = await Effect.runPromiseExit(Effect.provide(entry.stores.timers.send(event), entry.fs.layer))
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async observe(key) {
    const entry = await entryFor(key)
    return await Effect.runPromise(entry.stores.timers.get())
  },
}

export const options: Options<Timers> = { keys: ["timers-a", "timers-b"] }
