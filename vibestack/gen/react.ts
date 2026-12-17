// The React face of a generated state machine: gen/<name>.react.ts beside gen/<name>.effect.{ts,vibe} or gen/<name>.store.ts.
import { SENDER } from "./classify.ts";

// eslint-disable-next-line no-control-regex
export function reactNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function reactNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

export function reactNameValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
  if (Array.isArray(value)) {
    if (depth >= 32 || seen.has(value)) return value
    seen.add(value)
    const items = value.map((item) => reactNameValue(item, depth + 1, seen))
    seen.delete(value)
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32 || seen.has(value)) return value
    seen.add(value)
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = reactNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: reactNameValue(item, depth + 1, seen), writable: true, enumerable: true, configurable: true })
      else plain[clean] = reactNameValue(item, depth + 1, seen)
    }
    seen.delete(value)
    return plain
  }
  return value
}

export function reactNameName(value: unknown): string {
  return typeof value === "string" ? reactNameText(value) : ""
}

function shallowEqualLines(): string[] {
  return [
    `export function shallowEqual<T>(a: T, b: T): boolean {`,
    `  if (Object.is(a, b)) return true;`,
    `  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;`,
    `  if (Array.isArray(a) || Array.isArray(b)) {`,
    `    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;`,
    `    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;`,
    `    return true;`,
    `  }`,
    `  const keysA = Object.keys(a);`,
    `  const keysB = Object.keys(b);`,
    `  if (keysA.length !== keysB.length) return false;`,
    `  for (const k of keysA) {`,
    `    if (!Object.hasOwn(b, k) || !Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;`,
    `  }`,
    `  return true;`,
    `}`,
  ];
}

function plainReactHook(name: string, source: string): string {
  return [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// Zero-Effect React hooks for gen/${name}.store.ts.`,
    `import { useCallback, useMemo, useSyncExternalStore } from "react";`,
    `import type { PlainMachine } from "./${name}.store.ts";`,
    ``,
    `type State = ReturnType<PlainMachine["get"]>;`,
    `type Selector<Selected> = (state: State) => Selected;`,
    `type Equality<Selected> = (previous: Selected, next: Selected) => boolean;`,
    `export interface PlainMachineResult<Selected> {`,
    `  readonly state: Selected;`,
    `  readonly can: PlainMachine["can"];`,
    `  readonly send: PlainMachine["send"];`,
    `}`,
    ``,
    ...shallowEqualLines(),
    ``,
    `export function useMachine(machine: PlainMachine): PlainMachineResult<State>;`,
    `export function useMachine<Selected>(`,
    `  machine: PlainMachine,`,
    `  select: Selector<Selected>,`,
    `  equals?: Equality<Selected>,`,
    `): PlainMachineResult<Selected>;`,
    `export function useMachine<Selected = State>(`,
    `  machine: PlainMachine,`,
    `  select?: Selector<Selected>,`,
    `  equals: Equality<Selected> = Object.is,`,
    `): PlainMachineResult<Selected> {`,
    `  const memo = useMemo<{ hasMemo: boolean; snapshot: State | undefined; select: Selector<Selected> | undefined; state: Selected | undefined }>(`,
    `    () => ({ hasMemo: false, snapshot: undefined, select: undefined, state: undefined }),`,
    `    [machine],`,
    `  );`,
    `  const getSnapshot = useCallback<() => Selected>(() => {`,
    `    const nextSnapshot = machine.get();`,
    `    if (select === undefined) {`,
    `      memo.hasMemo = false;`,
    `      return nextSnapshot as unknown as Selected;`,
    `    }`,
    `    if (memo.hasMemo && Object.is(memo.snapshot, nextSnapshot) && Object.is(memo.select, select)) {`,
    `      return memo.state as Selected;`,
    `    }`,
    `    const nextState = select(nextSnapshot);`,
    `    if (memo.hasMemo && equals(memo.state as Selected, nextState)) {`,
    `      memo.snapshot = nextSnapshot;`,
    `      memo.select = select;`,
    `      return memo.state as Selected;`,
    `    }`,
    `    memo.hasMemo = true;`,
    `    memo.snapshot = nextSnapshot;`,
    `    memo.select = select;`,
    `    memo.state = nextState;`,
    `    return nextState;`,
    `  }, [machine, select, equals, memo]);`,
    `  const state = useSyncExternalStore(machine.subscribe, getSnapshot, getSnapshot);`,
    `  return useMemo(() => ({ state, can: machine.can, send: machine.send }), [state, machine]);`,
    `}`,
    ``,
    `export function useMachineSelector<Selected>(`,
    `  machine: PlainMachine,`,
    `  select: Selector<Selected>,`,
    `  equals: Equality<Selected> = Object.is,`,
    `): Selected {`,
    `  return useMachine(machine, select, equals).state;`,
    `}`,
    ``,
  ].join("\n");
}

/**
 * `text` is gen/<name>.ts. A state machine gets `useMachine` and `useMachineSelector` for React; a library gets nothing.
 * For `runtime === "effect"`, imports from `./${name}.effect.vibe` when `lang === "vibelang"` and `./${name}.effect.ts` otherwise.
 * For `runtime === "plain"`, emits zero-Effect hooks over `./${name}.store.ts`.
 */
export function reactHook(
  name: string,
  source: string,
  text: string,
  runtime: "effect" | "plain" = "effect",
  lang: "ts" | "vibelang" = "ts",
): string | undefined {
  name = reactNameText(name); source = reactNameText(source); text = reactNameSource(text); runtime = reactNameText(runtime) as typeof runtime; lang = reactNameText(lang) as typeof lang;
  const step = text.match(new RegExp(`^export function step\\(current: .+?, event: Event(, ${SENDER}: .+?)?\\): `, "m"));
  if (!step) return undefined;
  if (runtime === "plain") return plainReactHook(name, source);
  const effectModule = lang === "vibelang" ? `./${name}.effect.vibe` : `./${name}.effect.ts`;
  const by = step[1] ? `, ${SENDER}: By` : "";
  const admitted = /^export const admits: /m.test(text);
  const signed = step[1] ? `, ${SENDER}: Sender<${admitted ? `(typeof admits)[Sending["type"]][number]` : "By"}>` : "";
  const passed = step[1] ? `, ${SENDER}` : "";
  const send = `<Sending extends Event>(event: Sending${signed})`;
  return [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// gen/${name}.${reactNameText(lang) === "vibelang" ? "effect.vibe" : "effect.ts"} for React: the state of its Machine for a component, and the events the rules allow.`,
    `import { Cause, Effect, Exit, type ManagedRuntime, Option, Stream } from "effect";`,
    `import React from "react";`,
    `import type { Proven${step[1] ? ", Sender" : ""} } from "./_machine.ts";`,
    `import { type Event, type Rejected, ${admitted ? "type admits, " : ""}Machine, enabled, step } from ${JSON.stringify(effectModule)};`,
    ``,
    `type State = Parameters<typeof enabled>[0];`,
    ...(step[1] ? [`type By = Parameters<typeof enabled>[2];`] : []),
    `type Sent<Sending extends Event> = Proven<ReturnType<typeof step>, ${JSON.stringify(name)}, Sending>;`,
    `type Send<E> = ${send} => Promise<Exit.Exit<Sent<Sending>, Rejected | E>>;`,
    ``,
    `type Snapshot<E> = { readonly state: State | undefined; readonly cause?: Cause.Cause<E> };`,
    `type SelectedSnapshot<E, Selected> = { readonly state: Selected; readonly cause?: Cause.Cause<E> };`,
    `type Selector<Selected> = (state: State | undefined) => Selected;`,
    `type Equality<Selected> = (previous: Selected, next: Selected) => boolean;`,
    `type MachineResult<E, Selected> = {`,
    `  readonly state: Selected;`,
    `  readonly cause: Cause.Cause<E> | undefined;`,
    `  readonly can: (event: Event${by}) => boolean;`,
    `  readonly send: Send<E>;`,
    `};`,
    `type Store<E> = {`,
    `  readonly get: () => Snapshot<E>;`,
    `  readonly subscribe: (notify: () => void) => () => void;`,
    `  readonly can: (event: Event${by}) => boolean;`,
    `  readonly send: Send<E>;`,
    `  readonly seed: (first: Snapshot<E>) => void;`,
    `};`,
    `const stores = new WeakMap<object, unknown>();`,
    `const activeStops = new Set<() => void>();`,
    `const hot = (import.meta as ImportMeta & { readonly hot?: { dispose: (cb: () => void) => void } }).hot;`,
    `hot?.dispose(() => {`,
    `  for (const stop of [...activeStops]) stop();`,
    `});`,
    ``,
    `function storeFor<E>(runtime: ManagedRuntime.ManagedRuntime<Machine, E>): Store<E> {`,
    `  const known = stores.get(runtime) as Store<E> | undefined;`,
    `  if (known) return known;`,
    `  let seen: Snapshot<E> = { state: undefined };`,
    `  const listeners = new Set<() => void>();`,
    `  let active: object | undefined;`,
    `  let stop: (() => void) | undefined;`,
    `  let teardownPending = false;`,
    `  let stale = true;`,
    `  const store: Store<E> = {`,
    `    get: () => {`,
    `      if (stale && !active && seen.state === undefined) {`,
    `        if (runtime.cachedContext !== undefined) {`,
    `          const now = runtime.runSyncExit(Machine.use((machine) => machine.get()));`,
    `          if (Exit.isSuccess(now)) seen = { state: now.value };`,
    `          stale = false;`,
    `        }`,
    `      } else {`,
    `        stale = false;`,
    `      }`,
    `      return seen;`,
    `    },`,
    `    subscribe: (notify) => {`,
    `      listeners.add(notify);`,
    `      teardownPending = false;`,
    `      if (!active) {`,
    `        const token = {};`,
    `        active = token;`,
    `        const show = (next: Snapshot<E>) => {`,
    `          if (active !== token) return;`,
    `          if (Object.is(seen.state, next.state) && Object.is(seen.cause, next.cause)) return;`,
    `          seen = next;`,
    `          if (listeners.size === 1) {`,
    `            listeners.values().next().value!();`,
    `          } else {`,
    `            for (const listener of [...listeners]) listener();`,
    `          }`,
    `        };`,
    `        const stored = () => runtime.runSyncExit(Machine.use((machine) => machine.get()));`,
    `        const latest = (changed: State) => {`,
    `          const now = stored();`,
    `          return Exit.isSuccess(now) ? now.value : changed;`,
    `        };`,
    `        const refresh = () => {`,
    `          if (runtime.cachedContext === undefined) return;`,
    `          const now = stored();`,
    `          if (Exit.isSuccess(now)) show({ state: now.value });`,
    `        };`,
    `        const restored = (event: PageTransitionEvent) => {`,
    `          if (event.persisted) refresh();`,
    `        };`,
    `        const page = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : undefined;`,
    `        page?.addEventListener("pageshow", restored);`,
    `        page?.addEventListener("storage", refresh);`,
    `        const fiber = runtime.runFork(Machine.use((machine) => Stream.runForEach(machine.changes, (state) => Effect.sync(() => show({ state: latest(state) })))));`,
    `        const stopFiber = () => {`,
    `          page?.removeEventListener("pageshow", restored);`,
    `          page?.removeEventListener("storage", refresh);`,
    `          activeStops.delete(stopFiber);`,
    `          if (active === token) active = undefined;`,
    `          if (stop === stopFiber) stop = undefined;`,
    `          fiber.interruptUnsafe();`,
    `        };`,
    `        activeStops.add(stopFiber);`,
    `        stop = stopFiber;`,
    `        fiber.addObserver((exit) => { if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) show({ ...seen, cause: exit.cause }); });`,
    `      }`,
    `      return () => {`,
    `        listeners.delete(notify);`,
    `        if (!listeners.size && !teardownPending) {`,
    `          teardownPending = true;`,
    `          queueMicrotask(() => {`,
    `            teardownPending = false;`,
    `            if (!listeners.size) {`,
    `              stop?.();`,
    `              seen = { state: undefined };`,
    `              stale = true;`,
    `            }`,
    `          });`,
    `        }`,
    `      };`,
    `    },`,
    `    can: (event: Event${by}) => seen.state !== undefined && enabled(seen.state, event${passed}),`,
    `    send: ${send} => runtime.runPromiseExit(Machine.use((machine) => machine.send(event${passed}))),`,
    `    seed: (first) => {`,
    `      if (seen.state === undefined && seen.cause === undefined) seen = first;`,
    `    },`,
    `  };`,
    `  stores.set(runtime, store);`,
    `  return store;`,
    `}`,
    ``,
    `/**`,
    ` * Builds \`runtime\`'s layer and keeps its Machine's state, or why it gives none, for the first render of a component`,
    ` * given \`runtime\`, which then shows that state and \`can\` answers from it at once. Await it before handing a mounted`,
    ` * component another runtime, as a hot update does, so nothing it renders goes back to undefined.`,
    ` */`,
    `export async function ready<E>(runtime: ManagedRuntime.ManagedRuntime<Machine, E>): Promise<void> {`,
    `  const first = await runtime.runPromiseExit(Machine.use((machine) => Stream.runHead(machine.changes)));`,
    `  storeFor(runtime).seed(Exit.isSuccess(first) ? { state: Option.getOrUndefined(first.value) } : { state: undefined, cause: first.cause });`,
    `}`,
    ``,
    ...shallowEqualLines(),
    ``,
    `/**`,
    ` * The Machine that \`runtime\` provides, shared by its components. \`state\` is undefined until the machine has`,
    ` * given one, \`ready\` has kept one or \`runtime\` is built and its Machine holds one, as when a component is`,
    ` * mounted again, and \`cause\` is why it gives none or no more. Pass \`select\` (and optional`,
    ` * \`equals\`) to re-render only when the selected slice changes. \`can\` and \`send\` are cached per runtime.`,
    ` */`,
    `function useSelectedSnapshot<E, Selected>(`,
    `  store: Store<E>,`,
    `  select: Selector<Selected> | undefined,`,
    `  equals: Equality<Selected>,`,
    `  includeCause: boolean,`,
    `): SelectedSnapshot<E, Selected> {`,
    `  const memo = React.useMemo<{ hasMemo: boolean; snapshot: Snapshot<E> | undefined; select: Selector<Selected> | undefined; result: SelectedSnapshot<E, Selected> | undefined }>(`,
    `    () => ({ hasMemo: false, snapshot: undefined, select: undefined, result: undefined }),`,
    `    [store],`,
    `  );`,
    `  const getSnapshot = React.useCallback<() => SelectedSnapshot<E, Selected>>(() => {`,
    `    const nextSnapshot = store.get();`,
    `    if (select === undefined) {`,
    `      memo.hasMemo = false;`,
    `      return nextSnapshot as unknown as SelectedSnapshot<E, Selected>;`,
    `    }`,
    `    if (memo.hasMemo && Object.is(memo.snapshot, nextSnapshot) && Object.is(memo.select, select)) {`,
    `      return memo.result!;`,
    `    }`,
    `    const nextState = select(nextSnapshot.state);`,
    `    if (`,
    `      memo.hasMemo`,
    `      && (!includeCause || Object.is(memo.result!.cause, nextSnapshot.cause))`,
    `      && equals(memo.result!.state, nextState)`,
    `    ) {`,
    `      memo.snapshot = nextSnapshot;`,
    `      memo.select = select;`,
    `      return memo.result!;`,
    `    }`,
    `    const result: SelectedSnapshot<E, Selected> = { state: nextState, cause: nextSnapshot.cause };`,
    `    memo.hasMemo = true;`,
    `    memo.snapshot = nextSnapshot;`,
    `    memo.select = select;`,
    `    memo.result = result;`,
    `    return result;`,
    `  }, [store, select, equals, includeCause, memo]);`,
    `  return React.useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);`,
    `}`,
    ``,
    `export function useMachine<E>(runtime: ManagedRuntime.ManagedRuntime<Machine, E>): MachineResult<E, State | undefined>;`,
    `export function useMachine<E, Selected>(`,
    `  runtime: ManagedRuntime.ManagedRuntime<Machine, E>,`,
    `  select: Selector<Selected>,`,
    `  equals?: Equality<Selected>,`,
    `): MachineResult<E, Selected>;`,
    `export function useMachine<E, Selected = State | undefined>(`,
    `  runtime: ManagedRuntime.ManagedRuntime<Machine, E>,`,
    `  select?: Selector<Selected>,`,
    `  equals: Equality<Selected> = Object.is,`,
    `): MachineResult<E, Selected> {`,
    `  const store = storeFor(runtime);`,
    `  const { state, cause } = useSelectedSnapshot(store, select, equals, true);`,
    `  return React.useMemo(() => ({ state, cause, can: store.can, send: store.send }), [state, cause, store]);`,
    `}`,
    ``,
    `export function useMachineSelector<E, Selected>(`,
    `  runtime: ManagedRuntime.ManagedRuntime<Machine, E>,`,
    `  select: Selector<Selected>,`,
    `  equals: Equality<Selected> = Object.is,`,
    `): Selected {`,
    `  const store = storeFor(runtime);`,
    `  return useSelectedSnapshot(store, select, equals, false).state;`,
    `}`,
    ``,
  ].join("\n");
}
