import { Effect, Exit, ManagedRuntime, type Layer } from "effect"
import { openClockStores } from "../../src/keeper.vibe"
import { memoryFileSystem } from "../support/memory-fs.ts"

type Stores = Effect.Success<ReturnType<typeof openClockStores>>

interface Kept {
  readonly dir: string
  readonly fs: ReturnType<typeof memoryFileSystem>
  stores: Stores
}

interface MachineShape<S, Ev> {
  readonly send: (event: Ev) => Effect.Effect<unknown, unknown>
  readonly get: () => Effect.Effect<S>
}

export function createClockRuntimeDriver<Tag, S, Ev, Err>(
  machineTag: Effect.Effect<MachineShape<S, Ev>, never, Tag>,
  makeLayer: (key: string) => Layer.Layer<Tag, Err>,
  keys: readonly string[],
) {
  const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<Tag, Err>>()

  function runtimeFor(key: string) {
    const found = runtimes.get(key)
    if (found !== undefined) return found
    const made = ManagedRuntime.make(makeLayer(key))
    runtimes.set(key, made)
    return made
  }

  async function reset(): Promise<void> {
    const old = [...runtimes.values()]
    runtimes.clear()
    await Promise.all(old.map((rt) => rt.dispose()))
  }

  return {
    driver: {
      reset,
      async dispatch(key: string, event: Ev): Promise<"accepted" | "refused"> {
        const exit = await runtimeFor(key).runPromiseExit(
          Effect.flatMap(machineTag, (machine) => machine.send(event)),
        )
        return Exit.isSuccess(exit) ? "accepted" : "refused"
      },
      observe(key: string): Promise<S> {
        return runtimeFor(key).runPromise(
          Effect.flatMap(machineTag, (machine) => machine.get()),
        )
      },
      [Symbol.asyncDispose]: reset,
    },
    options: { keys: [...keys] },
  }
}

export function createClockStoreDriver<S, Ev extends { readonly type: string; readonly now?: number }>(
  select: (stores: Stores) => {
    readonly send: (event: Ev) => Effect.Effect<unknown, unknown, Layer.Success<Kept["fs"]["layer"]>>
    readonly get: () => Effect.Effect<S>
  },
  keys: readonly string[],
) {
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

  return {
    driver: {
      reset() {
        for (const entry of kept.values()) entry.fs.clear()
        kept.clear()
      },
      async dispatch(key: string, event: Ev): Promise<"accepted" | "refused"> {
        const entry = await entryFor(key)
        if (event.type === "reopen" && typeof event.now === "number") {
          entry.stores = await Effect.runPromise(Effect.provide(openClockStores(entry.dir, event.now), entry.fs.layer))
        }
        const exit = await Effect.runPromiseExit(Effect.provide(select(entry.stores).send(event), entry.fs.layer))
        return Exit.isSuccess(exit) ? "accepted" : "refused"
      },
      async observe(key: string): Promise<S> {
        const entry = await entryFor(key)
        return await Effect.runPromise(select(entry.stores).get())
      },
    },
    options: { keys: [...keys] },
  }
}
