import { parseGeneratedTs } from "./effect-ts.ts";
import { fail } from "./types.ts";

// eslint-disable-next-line no-control-regex
export function storeText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function storeSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

export function storeValue(value: unknown): unknown {
  if (typeof value === "string") return storeText(value)
  if (Array.isArray(value)) return value.map((item) => storeValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[storeText(key)] = storeValue(item)
    return plain
  }
  return value
}

export function storeName(value: unknown): string {
  return typeof value === "string" ? storeText(value) : ""
}

const STORE_OWN = [
  "Result",
  "Rejected",
  "NotAnEvent",
  "NotAState",
  "NotASender",
  "decodeEvent",
  "decodeState",
  "decodeSender",
  "apply",
  "PlainMachine",
  "AsyncStorage",
  "AsyncPlainMachine",
  "createMachine",
  "createStoredMachine",
  "StandardSchemas",
];

export function plainStoreTs(rawName: string, rawSource: string, rawText: string): string {
  const name = storeText(rawName);
  const source = storeText(rawSource);
  const text = storeSource(rawText);
  const parsed = storeValue(parseGeneratedTs(text)) as ReturnType<typeof parseGeneratedTs>;
  const { types: declared, consts: constants, funs } = parsed;
  const types = [...new Set(declared.map((d) => storeText(d.name)))];
  const isInstance = (c: { type: string }) => storeName(declared.find((d) => storeText(d.name) === storeText(c.type))?.shape.kind) === "instance";
  const consts = constants.filter((c) => !isInstance(c));
  const names = [...new Set([...consts.map((c) => storeText(c.name)), ...funs.map((f) => storeText(f.name))])];
  const step = funs.find((f) => storeText(f.name) === "step");

  const reExports = names.length ? [`export { ${names.join(", ")} } from "./${name}.ts";`] : [];
  if (!step) {
    return [
      `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
      `export type * from "./${name}.ts";`,
      ...reExports,
      ``,
    ].join("\n");
  }

  const reserved = STORE_OWN.map((n) => storeText(n)).find((n) => names.includes(n) || types.includes(n));
  if (reserved) fail(`${source}: \`${reserved}\` is a name of the generated plain store (gen/${name}.store.ts); name the definition otherwise`);

  const typed = (rawTypeText: string, otherwise: string) => { const typeText = storeText(rawTypeText); return types.includes(typeText) ? `T.${typeText}` : otherwise; };
  const state = typed(step.params[0].type, "Parameters<typeof M.step>[0]");
  const stepped = typed(step.returnType, "ReturnType<typeof M.step>");
  const sender = step.params[2] && typed(step.params[2].type, "Parameters<typeof M.step>[2]");
  const emits = storeText(step.returnType) !== storeText(step.params[0].type);
  const admitted = consts.some((c) => storeText(c.name) === "admits");
  const signed = (event: string) => (sender ? `, by: Sender<${admitted ? `(typeof M.admits)[${event}["type"]][number]` : sender}>` : "");
  const byParam = sender ? `, by: ${sender}` : "";
  const passed = sender ? ", by" : "";
  const proven = (event: string) => `Proven<${stepped}, ${JSON.stringify(name)}, ${event}>`;
  const usesBigInt = /\bbigint\b/.test(text);
  const stringifyExpr = usesBigInt
    ? `JSON.stringify(next, (_k, v) => (typeof v === "bigint" ? v.toString() : v))`
    : `JSON.stringify(next)`;

  return [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// Zero-Effect store for gen/${name}.ts.`,
    `export type * from "./${name}.ts";`,
    ...reExports,
    `import * as M from "./${name}.ts";`,
    `import type * as T from "./${name}.ts";`,
    `import { type Proven${sender ? ", type Sender" : ""}, prove } from "./_machine.ts";`,
    ``,
    `export type Result<A, E> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: E };`,
    `export type Rejected = { readonly _tag: "Rejected"; readonly event: T.Event; readonly state: ${state}${sender ? `; readonly by: ${sender}` : ""} };`,
    `export type NotAnEvent = { readonly _tag: "NotAnEvent"; readonly input: unknown };`,
    `export type NotAState = { readonly _tag: "NotAState"; readonly input: unknown };`,
    ...(sender ? [`export type NotASender = { readonly _tag: "NotASender"; readonly input: unknown };`] : []),
    ``,
    `const frozen = new WeakSet<object>();`,
    `function freeze<A>(value: A): A {`,
    `  if (value === null || typeof value !== "object" || frozen.has(value)) return value;`,
    `  if (!Object.isFrozen(value)) Object.freeze(value);`,
    `  frozen.add(value);`,
    `  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) freeze(value[i]); }`,
    `  else { for (const key of Object.keys(value)) freeze((value as Record<string, unknown>)[key]); }`,
    `  return value;`,
    `}`,
    `function capture<A>(value: A, seen = new WeakMap<object, unknown>()): A {`,
    `  if (value === null || typeof value !== "object" || frozen.has(value)) return value;`,
    `  const existing = seen.get(value);`,
    `  if (existing !== undefined) return existing as A;`,
    `  if (Array.isArray(value)) {`,
    `    const copy: unknown[] = new Array(value.length);`,
    `    seen.set(value, copy);`,
    `    for (let i = 0; i < value.length; i++) copy[i] = capture(value[i], seen);`,
    `    Object.freeze(copy);`,
    `    frozen.add(copy);`,
    `    return copy as A;`,
    `  }`,
    `  const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};`,
    `  seen.set(value, copy);`,
    `  for (const key of Object.keys(value)) {`,
    `    const item = capture((value as Record<string, unknown>)[key], seen);`,
    `    if (key === "__proto__") Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });`,
    `    else copy[key] = item;`,
    `  }`,
    `  Object.freeze(copy);`,
    `  frozen.add(copy);`,
    `  return copy as A;`,
    `}`,
    ``,
    `export function decodeEvent(input: unknown): Result<T.Event, NotAnEvent> {`,
    `  const event = M.parseEvent(input);`,
    `  return event === undefined ? { ok: false, error: { _tag: "NotAnEvent", input } } : { ok: true, value: freeze(event) };`,
    `}`,
    `export function decodeState(input: unknown): Result<${state}, NotAState> {`,
    `  const parsed = M.parseState(input);`,
    `  return parsed === undefined ? { ok: false, error: { _tag: "NotAState", input } } : { ok: true, value: freeze(parsed) };`,
    `}`,
    ...(sender ? [
      `export function decodeSender(input: unknown): Result<${sender}, NotASender> {`,
      `  const parsed = M.parseSender(input);`,
      `  return parsed === undefined ? { ok: false, error: { _tag: "NotASender", input } } : { ok: true, value: freeze(parsed) };`,
      `}`,
    ] : []),
    `export function apply<E extends T.Event>(current: ${state}, event: E${signed("E")}): Result<${proven("E")}, Rejected> {`,
    `  if (!M.enabled(current, event${passed})) return { ok: false, error: { _tag: "Rejected", event, state: current${passed} } };`,
    `  return { ok: true, value: freeze(prove(${JSON.stringify(name)}, freeze(M.step(current, event${passed})), event)) };`,
    `}`,
    ``,
    `export interface PlainMachine {`,
    `  get(): ${state};`,
    `  subscribe(listener: () => void): () => void;`,
    `  can(event: T.Event${byParam}): boolean;`,
    `  send<E extends T.Event>(event: E${signed("E")}): Result<${proven("E")}, Rejected>;`,
    `  receive(input: unknown${signed("T.Event")}): Result<${proven("T.Event")}, NotAnEvent | Rejected>;`,
    `}`,
    `export interface AsyncStorage {`,
    `  get(key: string): string | undefined | Promise<string | undefined>;`,
    `  set(key: string, value: string): void | Promise<void>;`,
    `}`,
    `export interface AsyncPlainMachine {`,
    `  get(): Promise<${state}>;`,
    `  subscribe(listener: () => void): () => void;`,
    `  send<E extends T.Event>(event: E${signed("E")}): Promise<Result<${proven("E")}, Rejected>>;`,
    `  receive(input: unknown${signed("T.Event")}): Promise<Result<${proven("T.Event")}, NotAnEvent | Rejected>>;`,
    `}`,
    ``,
    `export function createMachine(start: ${state} = M.initial): PlainMachine {`,
    `  let state = start === M.initial ? freeze(start) : capture(start);`,
    `  const listeners = new Set<() => void>();`,
    `  const notify = () => { for (const listener of [...listeners]) listener(); };`,
    `  const send = <E extends T.Event>(event: E${signed("E")}): Result<${proven("E")}, Rejected> => {`,
    `    const input = capture({ event${passed} });`,
    `    if (!M.enabled(state, input.event${sender ? ", input.by" : ""})) return { ok: false, error: { _tag: "Rejected", ...input, state } };`,
    `    const next = freeze(M.step(state, input.event${sender ? ", input.by" : ""}));`,
    `    const nextState = ${emits ? "next.state" : "next"};`,
    `    const changed = !Object.is(state, nextState);`,
    `    state = nextState;`,
    `    if (changed) notify();`,
    `    return { ok: true, value: freeze(prove(${JSON.stringify(name)}, next, input.event)) };`,
    `  };`,
    `  return {`,
    `    get: () => state,`,
    `    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },`,
    `    can: (event${byParam}) => M.enabled(state, event${passed}),`,
    `    send,`,
    `    receive: (input${signed("T.Event")}) => {`,
    `      const decoded = decodeEvent(input);`,
    `      return decoded.ok ? send(decoded.value${passed}) : decoded;`,
    `    },`,
    `  };`,
    `}`,
    ``,
    `function parseStored(raw: string): Result<${state}, NotAState> {`,
    `  let parsed: unknown;`,
    `  try { parsed = JSON.parse(raw) as unknown; } catch { return { ok: false, error: { _tag: "NotAState", input: raw } }; }`,
    `  return decodeState(parsed);`,
    `}`,
    ``,
    `export async function createStoredMachine(storage: AsyncStorage, key: string, start: ${state} = M.initial): Promise<Result<AsyncPlainMachine, NotAState>> {`,
    `  const fallback = start === M.initial ? freeze(start) : capture(start);`,
    `  const readState = async (): Promise<Result<${state}, NotAState>> => {`,
    `    const found = await storage.get(key);`,
    `    return found === undefined ? { ok: true, value: fallback } : parseStored(found);`,
    `  };`,
    `  const first = await readState();`,
    `  if (!first.ok) return first;`,
    `  const listeners = new Set<() => void>();`,
    `  const notify = () => { for (const listener of [...listeners]) listener(); };`,
    `  let queue: Promise<unknown> = Promise.resolve();`,
    `  const enqueue = <R>(task: () => Promise<R>): Promise<R> => {`,
    `    const run = queue.then(task, task);`,
    `    queue = run.then(() => undefined, () => undefined);`,
    `    return run;`,
    `  };`,
    `  const send = <E extends T.Event>(event: E${signed("E")}): Promise<Result<${proven("E")}, Rejected>> => {`,
    `    const input = capture({ event${passed} });`,
    `    return enqueue(async () => {`,
    `      const loaded = await readState();`,
    `      if (!loaded.ok) throw Object.assign(new Error("Stored value is not a valid state"), { cause: loaded.error });`,
    `      const current = loaded.value;`,
    `      if (!M.enabled(current, input.event${sender ? ", input.by" : ""})) return { ok: false, error: { _tag: "Rejected", ...input, state: current } };`,
    `      const next = freeze(M.step(current, input.event${sender ? ", input.by" : ""}));`,
    `      const nextState = ${emits ? "next.state" : "next"};`,
    `      const raw = ${stringifyExpr.replace("next", "nextState")};`,
    `      await storage.set(key, raw);`,
    `      if (!Object.is(current, nextState)) notify();`,
    `      return { ok: true, value: freeze(prove(${JSON.stringify(name)}, next, input.event)) };`,
    `    });`,
    `  };`,
    `  return {`,
    `    ok: true,`,
    `    value: {`,
    `      get: async () => {`,
    `        const loaded = await readState();`,
    `        if (!loaded.ok) throw Object.assign(new Error("Stored value is not a valid state"), { cause: loaded.error });`,
    `        return loaded.value;`,
    `      },`,
    `      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },`,
    `      send,`,
    `      receive: async (input${signed("T.Event")}) => {`,
    `        const decoded = decodeEvent(input);`,
    `        return decoded.ok ? send(decoded.value${passed}) : decoded;`,
    `      },`,
    `    },`,
    `  };`,
    `}`,
    ``,
    `interface StandardSchemaV1<Input = unknown, Output = Input> {`,
    `  readonly "~standard": {`,
    `    readonly version: 1;`,
    `    readonly vendor: "vibestack";`,
    `    readonly validate: (value: unknown) => { readonly value: Output } | { readonly issues: ReadonlyArray<{ readonly message: string }> };`,
    `    readonly types?: { readonly input: Input; readonly output: Output };`,
    `  };`,
    `}`,
    `function standardWrapper<A, E>(decode: (input: unknown) => Result<A, E>, label: string): StandardSchemaV1<unknown, A> {`,
    `  return {`,
    `    "~standard": {`,
    `      version: 1,`,
    `      vendor: "vibestack",`,
    `      validate: (value) => {`,
    `        const res = decode(value);`,
    `        return res.ok ? { value: res.value } : { issues: [{ message: \`Invalid \${label}\` }] };`,
    `      },`,
    `    },`,
    `  };`,
    `}`,
    `export const StandardSchemas = {`,
    `  Event: standardWrapper(decodeEvent, "Event"),`,
    `  State: standardWrapper(decodeState, "State"),`,
    ...(sender ? [`  Sender: standardWrapper(decodeSender, "Sender"),`] : []),
    `} as const;`,
    ``,
  ].join("\n");
}
