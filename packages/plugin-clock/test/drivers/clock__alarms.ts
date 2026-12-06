// spec/clock/alarms.md, "Story: Manage my alarms"; spec/clock/alarms.md, "Story: Ring, snooze, dismiss, and recover alarms"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/clock__alarms.conformance.ts"
import type { Alarms } from "../../gen/clock__alarms.ts"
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

export const driver: Driver<Alarms> = {
  reset() {
    for (const entry of kept.values()) entry.fs.clear()
    kept.clear()
  },
  async dispatch(key, event) {
    const entry = await entryFor(key)
    if (event.type === "reopen") {
      entry.stores = await Effect.runPromise(Effect.provide(openClockStores(entry.dir, event.now), entry.fs.layer))
    }
    const exit = await Effect.runPromiseExit(Effect.provide(entry.stores.alarms.send(event), entry.fs.layer))
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async observe(key) {
    const entry = await entryFor(key)
    return await Effect.runPromise(entry.stores.alarms.get())
  },
}

export const options: Options<Alarms> = { keys: ["alarms-a", "alarms-b"] }
