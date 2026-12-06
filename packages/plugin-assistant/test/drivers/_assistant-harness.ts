import { Effect, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

export interface SyncSession<S, E> {
  readonly state: () => Effect.Effect<S>;
  readonly step: (event: E) => Effect.Effect<S | undefined>;
}

export function assistantSessionDriver<S, E>(create: () => Effect.Effect<SyncSession<S, E>>) {
  const sessions = new Map<string, SyncSession<S, E>>();
  const sessionFor = (key: string): SyncSession<S, E> => {
    const found = sessions.get(key);
    if (found !== undefined) return found;
    const made = Effect.runSync(create());
    sessions.set(key, made);
    return made;
  };
  return {
    reset() {
      sessions.clear();
    },
    dispatch: (key: string, event: E): "accepted" | "refused" =>
      Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
    observe: (key: string): S => Effect.runSync(sessionFor(key).state()),
  };
}

export function assistantStoreDriver<S, E>(
  step: (key: string, event: E) => Effect.Effect<unknown, unknown, KeyValueStore.KeyValueStore>,
  state: (key: string) => Effect.Effect<S, unknown, KeyValueStore.KeyValueStore>,
) {
  const makeRuntime = () => ManagedRuntime.make(KeyValueStore.layerMemory);
  type StoreRuntime = ReturnType<typeof makeRuntime>;
  const runtimes = new Map<string, StoreRuntime>();
  const runtimeFor = (key: string): StoreRuntime => {
    const found = runtimes.get(key);
    if (found !== undefined) return found;
    const made = makeRuntime();
    runtimes.set(key, made);
    return made;
  };
  const reset = async (): Promise<void> => {
    const old = [...runtimes.values()];
    runtimes.clear();
    await Promise.all(old.map((rt) => rt.dispose()));
  };
  return {
    reset,
    async dispatch(key: string, event: E): Promise<"accepted" | "refused"> {
      const next = await runtimeFor(key).runPromise(step(key, event));
      return next === undefined ? "refused" : "accepted";
    },
    observe: (key: string): Promise<S> => runtimeFor(key).runPromise(state(key)),
    [Symbol.asyncDispose]: reset,
  };
}
