import { Effect, Exit, type Layer, ManagedRuntime } from "effect";

export interface OutputMachine<S, Ev, Fx> {
  readonly get: () => Effect.Effect<S>;
  readonly send: (event: Ev) => Effect.Effect<{ readonly state: S; readonly out: readonly Fx[] }, unknown>;
  readonly receive: (raw: unknown) => Effect.Effect<{ readonly state: S; readonly out: readonly Fx[] }, unknown>;
}

export interface PlainMachine<S, Ev> {
  readonly get: () => Effect.Effect<S>;
  readonly send: (event: Ev) => Effect.Effect<unknown, unknown>;
  readonly receive: (raw: unknown) => Effect.Effect<unknown, unknown>;
}

export function mapsOutputDriver<S, Ev, Fx, Id>(
  makeLayer: () => Layer.Layer<Id, never, never>,
  readMachine: Effect.Effect<OutputMachine<S, Ev, Fx>, never, Id>,
  afterObserve?: (state: S) => void,
) {
  interface Held {
    readonly runtime: ManagedRuntime.ManagedRuntime<Id, never>;
    lastOut: readonly Fx[];
  }
  const held = new Map<string, Held>();
  const heldOf = (key: string): Held => {
    const existing = held.get(key);
    if (existing !== undefined) return existing;
    const created: Held = { runtime: ManagedRuntime.make(makeLayer()), lastOut: [] };
    held.set(key, created);
    return created;
  };
  const step = async (
    key: string,
    call: (machine: OutputMachine<S, Ev, Fx>) => Effect.Effect<{ readonly state: S; readonly out: readonly Fx[] }, unknown>,
  ): Promise<"accepted" | "refused"> => {
    const entry = heldOf(key);
    const result = await entry.runtime.runPromiseExit(Effect.flatMap(readMachine, call));
    if (Exit.isSuccess(result)) {
      entry.lastOut = result.value.out;
      return "accepted";
    }
    entry.lastOut = [];
    return "refused";
  };
  return {
    async reset() {
      const active = [...held.values()];
      held.clear();
      await Promise.all(active.map((entry) => entry.runtime.dispose()));
    },
    dispatch: (key: string, event: Ev) => step(key, (machine) => machine.send(event)),
    receive: (key: string, raw: unknown) => step(key, (machine) => machine.receive(raw)),
    async observe(key: string): Promise<S> {
      const state = await heldOf(key).runtime.runPromise(Effect.flatMap(readMachine, (machine) => machine.get()));
      afterObserve?.(state);
      return state;
    },
    observeOutput: (key: string): readonly Fx[] => heldOf(key).lastOut,
  };
}

export function mapsStateDriver<S, Ev, Id>(
  makeLayer: () => Layer.Layer<Id, never, never>,
  readMachine: Effect.Effect<PlainMachine<S, Ev>, never, Id>,
) {
  const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<Id, never>>();
  const runtimeOf = (key: string): ManagedRuntime.ManagedRuntime<Id, never> => {
    const existing = runtimes.get(key);
    if (existing !== undefined) return existing;
    const created = ManagedRuntime.make(makeLayer());
    runtimes.set(key, created);
    return created;
  };
  const step = async (
    key: string,
    call: (machine: PlainMachine<S, Ev>) => Effect.Effect<unknown, unknown>,
  ): Promise<"accepted" | "refused"> => {
    const result = await runtimeOf(key).runPromiseExit(Effect.flatMap(readMachine, call));
    return Exit.isSuccess(result) ? "accepted" : "refused";
  };
  return {
    async reset() {
      const active = [...runtimes.values()];
      runtimes.clear();
      await Promise.all(active.map((runtime) => runtime.dispose()));
    },
    dispatch: (key: string, event: Ev) => step(key, (machine) => machine.send(event)),
    receive: (key: string, raw: unknown) => step(key, (machine) => machine.receive(raw)),
    observe: (key: string): Promise<S> => runtimeOf(key).runPromise(Effect.flatMap(readMachine, (machine) => machine.get())),
  };
}
