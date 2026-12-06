// spec/clock/world.md, "Story: Track times around the world"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/clock__world.conformance.ts"
import type { WorldClock } from "../../gen/clock__world.ts"
import { openClockKeeper, type ClockKeeper, type ClockNotices } from "../../src/keeper.vibe"
import { memoryFileSystem } from "../support/memory-fs.ts"

interface Kept {
  readonly dir: string
  readonly fs: ReturnType<typeof memoryFileSystem>
  keeper: ClockKeeper
}

const silentNotices: ClockNotices = {
  post: () => Effect.void,
  withdraw: () => Effect.void,
}

const kept = new Map<string, Kept>()

const open = (directory: string, fs: ReturnType<typeof memoryFileSystem>) =>
  Effect.runPromise(Effect.provide(
    openClockKeeper({ directory, now: Effect.succeed(1_000_000), zone: () => "UTC", notices: silentNotices }),
    fs.layer,
  ))

async function entryFor(key: string): Promise<Kept> {
  const found = kept.get(key)
  if (found !== undefined) return found
  const fs = memoryFileSystem()
  const dir = `/clock/${key}`
  const keeper = await open(dir, fs)
  const made: Kept = { dir, fs, keeper }
  kept.set(key, made)
  return made
}

export const driver: Driver<WorldClock> & AsyncDisposable = {
  async reset() {
    for (const entry of kept.values()) {
      await Effect.runPromise(entry.keeper.close())
      entry.fs.clear()
    }
    kept.clear()
  },
  async dispatch(key, event) {
    const entry = await entryFor(key)
    if (event.type === "reopen") {
      await Effect.runPromise(entry.keeper.close())
      entry.keeper = await open(entry.dir, entry.fs)
      return "accepted"
    }
    const exit = await Effect.runPromiseExit(entry.keeper.world(event))
    return Exit.isSuccess(exit) ? "accepted" : "refused"
  },
  async observe(key) {
    const entry = await entryFor(key)
    return (await Effect.runPromise(entry.keeper.snapshot())).world
  },
  async [Symbol.asyncDispose]() {
    await driver.reset()
  },
}

export const options: Options<WorldClock> = { keys: ["world-a", "world-b"] }
