// spec/reminders/alerts.md, "Story: Alert on due reminders and act from the banner"; spec/reminders/app.md, "Story: Organize reminders across smart views and custom lists"
import { Effect, ManagedRuntime, type Layer } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"

interface StoredMachineHandle<S, E, O> {
  send(event: E): Effect.Effect<{ readonly out: readonly O[] }, { readonly _tag: "Rejected" }>
  receive(raw: unknown): Effect.Effect<{ readonly out: readonly O[] }, { readonly _tag: "Rejected" } | { readonly _tag: "NotAnEvent" }>
  get(): Effect.Effect<S>
}

export function storedMachineDriver<S, E, O, Id, LayerErr>(
  tag: Effect.Effect<StoredMachineHandle<S, E, O>, never, Id>,
  stored: (key: string) => Layer.Layer<Id, LayerErr, KeyValueStore.KeyValueStore>,
) {
  let runtime = ManagedRuntime.make(KeyValueStore.layerMemory)
  const outputs = new Map<string, readonly O[]>()
  const runStored = <A, Err>(key: string, work: Effect.Effect<A, Err, Id>): Promise<A> =>
    runtime.runPromise(Effect.provide(work, stored(key)))
  return {
    async reset() {
      await runtime.dispose()
      outputs.clear()
      runtime = ManagedRuntime.make(KeyValueStore.layerMemory)
    },
    dispatch(key: string, event: E) {
      return runStored(
        key,
        Effect.flatMap(tag, (machine) => machine.send(event)).pipe(
          Effect.map((moved) => {
            outputs.set(key, moved.out)
            return "accepted" as const
          }),
          Effect.catchTag("Rejected", () => {
            outputs.set(key, [])
            return Effect.succeed("refused" as const)
          }),
        ),
      )
    },
    receive(key: string, raw: unknown) {
      return runStored(
        key,
        Effect.flatMap(tag, (machine) => machine.receive(raw)).pipe(
          Effect.map((moved) => {
            outputs.set(key, moved.out)
            return "accepted" as const
          }),
          Effect.catchTags({
            NotAnEvent: () => {
              outputs.set(key, [])
              return Effect.succeed("refused" as const)
            },
            Rejected: () => {
              outputs.set(key, [])
              return Effect.succeed("refused" as const)
            },
          }),
        ),
      )
    },
    observe(key: string) {
      return runStored(key, Effect.flatMap(tag, (machine) => machine.get()))
    },
    observeOutput(key: string) {
      return outputs.get(key) ?? []
    },
    async [Symbol.asyncDispose]() {
      outputs.clear()
      await runtime.dispose()
    },
  }
}
