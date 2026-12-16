// spec/workflow/screen/index.md, "Story: Open a workflow"; spec/workflow/screen/list.md, "Story: Find a workflow"
import { Effect, Layer, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import type { Driver } from "../../gen/_conformance.ts";

interface ScreenMachine<S, E, O> {
  get(): Effect.Effect<S, never, never>;
  send(event: E): Effect.Effect<{ readonly state: S; readonly out: readonly O[] }, { readonly _tag: string }, never>;
  receive(input: unknown): Effect.Effect<{ readonly state: S; readonly out: readonly O[] }, { readonly _tag: string }, never>;
}

interface ScreenModule<S, E, O, I> {
  readonly Machine: {
    use<A, Err, R>(f: (machine: ScreenMachine<S, E, O>) => Effect.Effect<A, Err, R>): Effect.Effect<A, Err, I | R>;
  };
  stored(key: string): Layer.Layer<I, unknown, KeyValueStore.KeyValueStore>;
}

export function screenDriver<S, E, O, I>(
  namespace: string,
  mod: ScreenModule<S, E, O, I>,
  mapEffect?: (fx: O) => unknown,
): Driver<E, S> & AsyncDisposable {
  let generation = 0;
  const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<I, unknown>>();
  const outputs = new Map<string, readonly O[]>();

  function runtimeOf(key: string): ManagedRuntime.ManagedRuntime<I, unknown> {
    const existing = runtimes.get(key);
    if (existing !== undefined) return existing;
    const layer = Layer.provide(mod.stored(`${namespace}:${generation}:${key}`), KeyValueStore.layerMemory);
    const created = ManagedRuntime.make(layer);
    runtimes.set(key, created);
    return created;
  }

  async function runStep(
    key: string,
    call: (machine: ScreenMachine<S, E, O>) => Effect.Effect<{ readonly state: S; readonly out: readonly O[] }, { readonly _tag: string }, never>,
  ): Promise<"accepted" | "refused"> {
    const result = await runtimeOf(key).runPromise(
      Effect.result(mod.Machine.use(call)),
    );
    if (result._tag === "Success") {
      if (mapEffect !== undefined) {
        for (const fx of result.success.out) mapEffect(fx);
      }
      outputs.set(key, result.success.out);
      return "accepted";
    }
    outputs.set(key, []);
    if (result.failure._tag === "Rejected" || result.failure._tag === "NotAnEvent") return "refused";
    throw new Error(`The screen machine failed a step: ${result.failure._tag}`);
  }

  async function disposeAll(): Promise<void> {
    const all = [...runtimes.values()];
    runtimes.clear();
    outputs.clear();
    await Promise.all(all.map((runtime) => runtime.dispose()));
  }

  return {
    async reset() {
      generation += 1;
      await disposeAll();
    },
    dispatch(key: string, event: E) {
      return runStep(key, (machine) => machine.send(event));
    },
    receive(key: string, raw: unknown) {
      return runStep(key, (machine) => machine.receive(raw));
    },
    observe(key: string) {
      return runtimeOf(key).runPromise(mod.Machine.use((machine) => machine.get()));
    },
    observeOutput(key: string) {
      return outputs.get(key) ?? [];
    },
    async [Symbol.asyncDispose]() {
      await disposeAll();
    },
  };
}
