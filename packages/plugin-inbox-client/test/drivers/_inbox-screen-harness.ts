import { Effect, Layer, ManagedRuntime } from "effect";
import { KeyValueStore } from "effect/persistence";
import { InboxSenders } from "../../src/index.vibe";

interface StoredSpec<Tag, Shape, Err> {
  readonly Machine: Effect.Effect<Shape, never, Tag>;
  readonly stored: (key: string) => Layer.Layer<Tag, Err, KeyValueStore.KeyValueStore>;
}

interface OutputMachine<S> {
  readonly get: () => Effect.Effect<S>;
  readonly receive: (input: unknown) => Effect.Effect<{ readonly out: unknown }, unknown>;
}

interface PlainMachine<S> {
  readonly get: () => Effect.Effect<S>;
  readonly receive: (input: unknown) => Effect.Effect<unknown, unknown>;
}

type InboxSender = typeof InboxSenders.owner | typeof InboxSenders.agent | typeof InboxSenders.world;

interface SenderOutputMachine<S> {
  readonly get: () => Effect.Effect<S>;
  readonly receive: (input: unknown, by: InboxSender) => Effect.Effect<{ readonly out: unknown }, unknown>;
}

function inboxSenderOf(by: unknown): InboxSender | undefined {
  if (by === "Owner") return InboxSenders.owner;
  if (by === "Agent") return InboxSenders.agent;
  if (by === "World") return InboxSenders.world;
  return undefined;
}

function runtimePool<Tag, Shape, Err>(spec: StoredSpec<Tag, Shape, Err>) {
  let storeLayer = KeyValueStore.layerMemory;
  const runtimes = new Map<string, ManagedRuntime.ManagedRuntime<Tag, Err>>();

  const runtimeFor = (key: string) => {
    const found = runtimes.get(key);
    if (found) return found;
    const made = ManagedRuntime.make(Layer.provide(spec.stored(key), storeLayer));
    runtimes.set(key, made);
    return made;
  };

  async function reset(): Promise<void> {
    for (const rt of runtimes.values()) await rt.dispose();
    runtimes.clear();
    storeLayer = KeyValueStore.layerMemory;
  }

  return { runtimeFor, reset };
}

function createOutputDriver<Tag, S, Shape extends { readonly get: () => Effect.Effect<S> }, Err>(
  spec: StoredSpec<Tag, Shape, Err>,
  keys: readonly string[],
  step: (machine: Shape, input: unknown, by: unknown) => Effect.Effect<{ readonly out: unknown }, unknown> | undefined,
) {
  const pool = runtimePool(spec);
  const outputs = new Map<string, unknown>();

  async function runInput(key: string, input: unknown, by?: unknown): Promise<"accepted" | "refused"> {
    return pool.runtimeFor(key).runPromise(Effect.gen(function* () {
      const machine = yield* spec.Machine;
      const work = step(machine, input, by);
      if (work === undefined) {
        outputs.set(key, []);
        return "refused" as const;
      }
      const outcome = yield* Effect.result(work);
      if (outcome._tag === "Failure") {
        outputs.set(key, []);
        return "refused" as const;
      }
      outputs.set(key, outcome.success.out);
      return "accepted" as const;
    }));
  }

  return {
    driver: {
      async reset() {
        await pool.reset();
        outputs.clear();
      },
      dispatch: (key: string, event: unknown, by?: unknown) => runInput(key, event, by),
      receive: (key: string, raw: unknown, by?: unknown) => runInput(key, raw, by),
      observe: (key: string): Promise<S> => pool.runtimeFor(key).runPromise(Effect.flatMap(spec.Machine, (m) => m.get())),
      observeOutput: (key: string) => outputs.get(key) ?? [],
    },
    options: { keys: [...keys] },
  };
}

export function createInboxScreenDriver<Tag, S, Err>(
  spec: StoredSpec<Tag, OutputMachine<S>, Err>,
  keys: readonly string[],
) {
  return createOutputDriver<Tag, S, OutputMachine<S>, Err>(spec, keys, (machine, input) => machine.receive(input));
}

export function createInboxSenderScreenDriver<Tag, S, Err>(
  spec: StoredSpec<Tag, SenderOutputMachine<S>, Err>,
  keys: readonly string[],
) {
  return createOutputDriver<Tag, S, SenderOutputMachine<S>, Err>(spec, keys, (machine, input, by) => {
    const sender = inboxSenderOf(by);
    return sender === undefined ? undefined : machine.receive(input, sender);
  });
}

export function createInboxPlainScreenDriver<Tag, S, Err>(
  spec: StoredSpec<Tag, PlainMachine<S>, Err>,
  keys: readonly string[],
) {
  const pool = runtimePool(spec);

  async function runInput(key: string, input: unknown): Promise<"accepted" | "refused"> {
    return pool.runtimeFor(key).runPromise(Effect.gen(function* () {
      const machine = yield* spec.Machine;
      const outcome = yield* Effect.result(machine.receive(input));
      return outcome._tag === "Failure" ? ("refused" as const) : ("accepted" as const);
    }));
  }

  return {
    driver: {
      reset: () => pool.reset(),
      dispatch: (key: string, event: unknown) => runInput(key, event),
      receive: (key: string, raw: unknown) => runInput(key, raw),
      observe: (key: string) => pool.runtimeFor(key).runPromise(Effect.flatMap(spec.Machine, (m) => m.get())),
    },
    options: { keys: [...keys] },
  };
}
