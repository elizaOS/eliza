import { Effect, Exit, Layer, Scope } from "effect";
import { agent, owner, world } from "../../src/screen/senders.auth.vibe";

interface MachineSpec<Tag, Shape> {
  readonly Machine: Effect.Effect<Shape, never, Tag> & { readonly key: string };
  readonly machine: () => Layer.Layer<Tag>;
}

export async function closeOptionalScope(scope: Scope.Closeable | undefined): Promise<void> {
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void));
}

interface PlainScreenMachine<S, Ev> {
  readonly send: (event: Ev) => Effect.Effect<unknown, unknown>;
  readonly receive: (input: unknown) => Effect.Effect<unknown, unknown>;
  readonly get: () => Effect.Effect<S>;
}

interface OutputScreenMachine<S, Ev, Out> {
  readonly send: (event: Ev) => Effect.Effect<{ readonly out: readonly Out[] }, unknown>;
  readonly receive: (input: unknown) => Effect.Effect<{ readonly out: readonly Out[] }, unknown>;
  readonly get: () => Effect.Effect<S>;
}

type AgentScreenSender = typeof owner | typeof agent | typeof world;

interface SenderOutputScreenMachine<S, Out> {
  readonly receive: (input: unknown, by: AgentScreenSender) => Effect.Effect<{ readonly out: readonly Out[] }, unknown>;
  readonly get: () => Effect.Effect<S>;
}

function agentSenderOf(by: unknown): AgentScreenSender | undefined {
  if (by === "Owner") return owner;
  if (by === "Agent") return agent;
  if (by === "World") return world;
  return undefined;
}

function makeScopedPool<Tag, Shape, Extra>(
  spec: MachineSpec<Tag, Shape>,
  initExtra: () => Extra,
) {
  type Entry = { readonly scope: Scope.Closeable; readonly machine: Shape } & Extra;
  const entries = new Map<string, Entry>();

  async function entryFor(key: string): Promise<Entry> {
    const existing = entries.get(key);
    if (existing !== undefined) return existing;
    const scope = await Effect.runPromise(Scope.make());
    const built = await Effect.runPromise(Layer.buildWithScope(spec.machine(), scope));
    const machine = built.mapUnsafe.get(spec.Machine.key) as Shape;
    const created: Entry = { scope, machine, ...initExtra() };
    entries.set(key, created);
    return created;
  }

  async function reset(): Promise<void> {
    for (const entry of entries.values()) await Effect.runPromise(Scope.close(entry.scope, Exit.void));
    entries.clear();
  }

  return { entryFor, reset };
}

export function createCalendarPlainScreenDriver<Tag, S, Ev>(
  spec: MachineSpec<Tag, PlainScreenMachine<S, Ev>>,
  keys: readonly string[],
) {
  const pool = makeScopedPool(spec, () => ({}));

  async function send(key: string, run: (machine: PlainScreenMachine<S, Ev>) => Effect.Effect<unknown, unknown>): Promise<"accepted" | "refused"> {
    const entry = await pool.entryFor(key);
    const exit = await Effect.runPromise(Effect.exit(run(entry.machine)));
    return Exit.isFailure(exit) ? "refused" : "accepted";
  }

  return {
    driver: {
      reset: () => pool.reset(),
      dispatch: (key: string, event: Ev) => send(key, (machine) => machine.send(event)),
      receive: (key: string, raw: unknown) => send(key, (machine) => machine.receive(raw)),
      observe: async (key: string): Promise<S> => Effect.runPromise((await pool.entryFor(key)).machine.get()),
    },
    options: { keys: [...keys] },
  };
}

function createOutputScreenDriver<Tag, S, Out, Shape extends { readonly get: () => Effect.Effect<S> }>(
  spec: MachineSpec<Tag, Shape>,
  keys: readonly string[],
  step: (machine: Shape, input: unknown, by: unknown, isRaw: boolean) => Effect.Effect<{ readonly out: readonly Out[] }, unknown> | undefined,
) {
  const pool = makeScopedPool(spec, () => ({ out: [] as readonly Out[] }));

  async function send(key: string, input: unknown, by: unknown, isRaw: boolean): Promise<"accepted" | "refused"> {
    const entry = await pool.entryFor(key);
    const work = step(entry.machine, input, by, isRaw);
    if (work === undefined) {
      entry.out = [];
      return "refused";
    }
    const exit = await Effect.runPromise(Effect.exit(work));
    if (Exit.isFailure(exit)) {
      entry.out = [];
      return "refused";
    }
    entry.out = exit.value.out;
    return "accepted";
  }

  return {
    driver: {
      reset: () => pool.reset(),
      dispatch: (key: string, event: unknown, by?: unknown) => send(key, event, by, false),
      receive: (key: string, raw: unknown, by?: unknown) => send(key, raw, by, true),
      observe: async (key: string): Promise<S> => Effect.runPromise((await pool.entryFor(key)).machine.get()),
      observeOutput: async (key: string): Promise<readonly Out[]> => (await pool.entryFor(key)).out,
    },
    options: { keys: [...keys] },
  };
}

export function createCalendarScreenDriver<Tag, S, Ev, Out>(
  spec: MachineSpec<Tag, OutputScreenMachine<S, Ev, Out>>,
  keys: readonly string[],
) {
  return createOutputScreenDriver<Tag, S, Out, OutputScreenMachine<S, Ev, Out>>(
    spec,
    keys,
    (machine, input, _by, isRaw) => isRaw ? machine.receive(input) : machine.send(input as Ev),
  );
}

export function createCalendarAgentScreenDriver<Tag, S, Out>(
  spec: MachineSpec<Tag, SenderOutputScreenMachine<S, Out>>,
  keys: readonly string[],
) {
  return createOutputScreenDriver<Tag, S, Out, SenderOutputScreenMachine<S, Out>>(
    spec,
    keys,
    (machine, input, by) => {
      const sender = agentSenderOf(by);
      return sender === undefined ? undefined : machine.receive(input, sender);
    },
  );
}
