import { type Clock, Effect, Fiber, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as From from "../../src/screen/senders.auth.vibe";

export function manualClock(now: () => number): Clock.Clock {
  const nanos = () => BigInt(now()) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: now,
    currentTimeMillis: Effect.sync(now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: () => Effect.void,
  };
}

export const run = <A, E>(work: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(work);

export const defaultKeys = ["a", "b"] as const;

export const ownerOrPhone = (by: unknown) => by === "Owner" ? From.owner : by === "Phone" ? From.phone : undefined;

export function forkTracked<A, E>(
  work: Effect.Effect<A, E>,
): { readonly fiber: Fiber.Fiber<A, E>; readonly done: Promise<A | undefined> } {
  let resolveDone!: (value: A | undefined) => void;
  const done = new Promise<A | undefined>((resolve) => { resolveDone = resolve; });
  const fiber = Effect.runFork(
    work.pipe(
      Effect.tap((value) => Effect.sync(() => { resolveDone(value); })),
      Effect.onInterrupt(() => Effect.sync(() => { resolveDone(undefined); })),
    ),
  );
  return { fiber, done };
}

export async function waitGateOrDone(
  isPaused: () => boolean,
  setNotify: (fn: (() => void) | undefined) => void,
  done: Promise<unknown>,
): Promise<"paused" | "done"> {
  if (isPaused()) return "paused";
  const paused = new Promise<"paused">((resolve) => { setNotify(() => resolve("paused")); });
  const outcome = await Promise.race([paused, done.then(() => "done" as const)]);
  setNotify(undefined);
  return outcome;
}

export interface StoredMachineSpec<Tag, Shape, Err> {
  readonly Machine: Effect.Effect<Shape, never, Tag>;
  readonly stored: (key: string) => Layer.Layer<Tag, Err, KeyValueStore.KeyValueStore>;
}

interface PlainMachine<S> {
  readonly get: () => Effect.Effect<S>;
  readonly receive: (input: unknown) => Effect.Effect<unknown, unknown>;
}

interface SenderOutputMachine<S, Out, By> {
  readonly get: () => Effect.Effect<S>;
  readonly receive: (input: unknown, by: By) => Effect.Effect<{ readonly out: readonly Out[] }, unknown>;
}

function storedMachinePool<Tag, Shape, Err>(
  prefix: string,
  spec: StoredMachineSpec<Tag, Shape, Err>,
) {
  let storeLayer: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory;
  const machines = new Map<string, Shape>();

  async function machineOf(key: string): Promise<Shape> {
    const existing = machines.get(key);
    if (existing !== undefined) return existing;
    const made = await run(
      spec.Machine.pipe(
        Effect.provide(spec.stored(`${prefix}/${key}`).pipe(Layer.provide(storeLayer))),
      ),
    );
    machines.set(key, made);
    return made;
  }

  function reset(): void {
    machines.clear();
    storeLayer = KeyValueStore.layerMemory;
  }

  return { machineOf, reset };
}

export function createStoredScreenDriver<Tag, S, Err>(
  prefix: string,
  spec: StoredMachineSpec<Tag, PlainMachine<S>, Err>,
) {
  const pool = storedMachinePool(prefix, spec);

  async function sendRaw(key: string, raw: unknown): Promise<"accepted" | "refused"> {
    const machine = await pool.machineOf(key);
    return await run(
      machine.receive(raw).pipe(
        Effect.as("accepted" as const),
        Effect.catch(() => Effect.succeed("refused" as const)),
      ),
    );
  }

  return {
    reset: () => pool.reset(),
    dispatch: (key: string, event: unknown) => sendRaw(key, event),
    receive: (key: string, raw: unknown) => sendRaw(key, raw),
    observe: async (key: string) => await run((await pool.machineOf(key)).get()),
  };
}

export function createStoredSenderScreenDriver<Tag, S, Out, By, Err>(
  prefix: string,
  spec: StoredMachineSpec<Tag, SenderOutputMachine<S, Out, By>, Err>,
  senderOf: (by: unknown) => By | undefined,
) {
  const pool = storedMachinePool(prefix, spec);
  const outputs = new Map<string, readonly Out[]>();

  async function sendRaw(key: string, raw: unknown, by: unknown): Promise<"accepted" | "refused"> {
    outputs.set(key, []);
    const sender = senderOf(by);
    if (sender === undefined) return "refused";
    const machine = await pool.machineOf(key);
    return await run(
      machine.receive(raw, sender).pipe(
        Effect.map((moved) => {
          outputs.set(key, moved.out);
          return "accepted" as const;
        }),
        Effect.catch(() => Effect.succeed("refused" as const)),
      ),
    );
  }

  return {
    reset() {
      pool.reset();
      outputs.clear();
    },
    dispatch: (key: string, event: unknown, by: unknown) => sendRaw(key, event, by),
    receive: (key: string, raw: unknown, by: unknown) => sendRaw(key, raw, by),
    observe: async (key: string) => await run((await pool.machineOf(key)).get()),
    observeOutput: (key: string) => outputs.get(key) ?? [],
  };
}

export function createEntityPool<E>(
  create: () => Promise<E> | E,
  drain: (entity: E) => Promise<void>,
  onDispose?: () => void,
) {
  const entities = new Map<string, E>();

  async function get(key: string): Promise<E> {
    const existing = entities.get(key);
    if (existing !== undefined) return existing;
    const made = await create();
    entities.set(key, made);
    return made;
  }

  async function reset(): Promise<void> {
    for (const entity of entities.values()) await drain(entity);
    entities.clear();
  }

  async function dispose(): Promise<void> {
    await reset();
    onDispose?.();
  }

  function asDriver<Ev, V>(
    dispatch: (key: string, event: Ev) => Promise<"accepted" | "refused">,
    observe: (key: string) => Promise<V> | V,
  ) {
    return {
      reset,
      dispatch,
      observe,
      [Symbol.asyncDispose]: dispose,
    };
  }

  return { get, reset, dispose, asDriver };
}

export async function interruptFiber<A, E>(
  fiber: Fiber.Fiber<A, E> | undefined,
  done: Promise<unknown>,
): Promise<void> {
  if (fiber !== undefined) await run(Fiber.interrupt(fiber));
  await done;
}

export async function drainEntityFiber<A, E>(entity: {
  fiber: Fiber.Fiber<A, E> | undefined;
  readonly done: Promise<unknown>;
}): Promise<void> {
  const fiber = entity.fiber;
  entity.fiber = undefined;
  await interruptFiber(fiber, entity.done);
}

export class HarnessImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

export interface HarnessCanvasHooks<Bitmap> {
  readonly fillRect?: (buffer: Uint8ClampedArray, width: number, height: number) => void;
  readonly drawImage?: (buffer: Uint8ClampedArray, width: number, height: number, bitmap: Bitmap) => void;
  readonly defaultMime: string;
  readonly defaultBytes: Uint8Array<ArrayBuffer>;
}

export function makeHarnessCanvasClass<Bitmap>(hooks: HarnessCanvasHooks<Bitmap>) {
  return class HarnessCanvas {
    readonly width: number;
    readonly height: number;
    private readonly buffer: Uint8ClampedArray;

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.buffer = new Uint8ClampedArray(width * height * 4);
    }

    getContext() {
      const { buffer, width, height } = this;
      return {
        fillStyle: "",
        fillRect: () => { hooks.fillRect?.(buffer, width, height); },
        drawImage: (bitmap: Bitmap) => { hooks.drawImage?.(buffer, width, height, bitmap); },
        getImageData: () => ({ data: buffer }),
        putImageData: (image: { readonly data: Uint8ClampedArray }) => { buffer.set(image.data); },
      };
    }

    convertToBlob(opts?: { readonly type?: string }): Promise<Blob> {
      return Promise.resolve(new Blob([hooks.defaultBytes], { type: opts?.type ?? hooks.defaultMime }));
    }
  };
}

export function installGlobalOverrides(overrides: Readonly<Record<string, unknown>>): () => void {
  const saved = Object.entries(overrides).map(([name, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    return [name, desc] as const;
  });
  return () => {
    for (const [name, desc] of saved) {
      if (desc === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, desc);
    }
  };
}
