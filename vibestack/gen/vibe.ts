// The Effect face of a generated module in VibeLang: gen/<name>.effect.vibe beside gen/<name>.ts.
// Delegates parsing, Schema/StandardSchema/StandardJsonSchema generation, and snapshot helpers to gen/effect-ts.ts.
import { createHash } from "node:crypto";
import { subsetName } from "./admits.ts";
import {
  ADAPTER,
  parseGeneratedTs,
  schemaLines,
  snapshotHelperLines,
  type ParsedConst,
  type ParsedFun,
} from "./effect-ts.ts";
import { fail } from "./types.ts";

export { ADAPTER };

// eslint-disable-next-line no-control-regex
export function adapterText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function adapterSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const adapterValueIdFields = new Set(["name", "namespace"])
const adapterValueSourceFields = new Set(["text"])
export function adapterValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (adapterValueIdFields.has(field)) return adapterText(value)
    if (adapterValueSourceFields.has(field)) return adapterSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(adapterValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = adapterText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (adapterValueIdFields.has(field) || adapterValueSourceFields.has(field)) ? field : clean
      const cleaned = adapterValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function adapterName(value: unknown): string {
  return typeof value === "string" ? adapterText(value) : ""
}

const RUNTIME = "adapter_runtime";
const SCHEMAS = "Schemas";
const STANDARD_SCHEMAS = "StandardSchemas";
const STANDARD_JSON_SCHEMAS = "StandardJsonSchemas";
const OWN = ["Rejected", "NotAnEvent", "NotAState", "NotASender", "Machine", "machine", "machineOver", "stored", "apply", "decodeEvent", "decodeState", "decodeSender"];

interface CachedTemplate { readonly beforeKey: string; readonly afterKey?: string }

const TEMPLATE_CACHE_LIMIT = 64;
const templateCache = new Map<string, CachedTemplate>();

function decodeStoredStateLines(storageCodec: boolean, freeze: string): string[] {
  if (!storageCodec) return [`      const decoded = try decodeState(try Effect.try({ try: () => JSON.parse(found) as unknown, catch: () => new NotAState({ input: found }) }))`];
  return [
    `      const parsed = try Effect.try({ try: () => JSON.parse(found) as unknown, catch: () => new NotAState({ input: found }) })`,
    `      const storedState = parseStoredState(parsed)`,
    `      if (storedState === undefined) throw new NotAState({ input: parsed })`,
    `      const decoded = ${freeze}(storedState)`,
  ];
}

function buildVibeTemplate(name: string, source: string, text: string): CachedTemplate {
  const { types: declared, foreign, foreignTypes, consts: constants, funs } = parseGeneratedTs(text);
  const types = declared.map((d) => d.name);
  const isInstance = (c: ParsedConst) => declared.find((d) => d.name === c.type)?.shape.kind === "instance";
  const instances = constants.filter(isInstance);
  const consts = constants.filter((c) => !isInstance(c));
  const held = (c: ParsedConst) => `adapter_instance_${c.name}`;
  const doc = (said: string) => `  /** ${said ? `${said} ` : ""}@throws {never} */`;
  const narrowed = (f: ParsedFun) => {
    const some = f.params.length === 1 && f.returnType === "boolean" ? declared.find((d) => d.name === subsetName(f.name, f.params[0].type)) : undefined;
    return some?.shape.kind === "literals" && some.shape.of === f.params[0].type ? `${f.params[0].name} is ${some.name}` : f.returnType;
  };
  const wrapper = (f: ParsedFun) =>
    `${doc(f.doc)}\n  export function ${f.name}(${f.paramsText}): ${narrowed(f)} { return M.${f.name}(${f.params.map((p) => p.name).join(", ")}) }`;
  const names = [...consts.map((c) => c.name), ...funs.map((f) => f.name)];
  const freeze = `snapshot_${name}`;
  const capture = `snapshot_in_${name}`;
  const storedCache = `snapshot_cache_${name}`;
  const cacheSet = `snapshot_cache_set_${name}`;
  const prove = `adapter_prove_${name}`;
  const stringify = `adapter_stringify_${name}`;
  const step = funs.find((f) => f.name === "step");
  const storageCodec = names.includes("parseStoredState");

  const reserved = (step ? [...OWN, SCHEMAS, STANDARD_SCHEMAS, STANDARD_JSON_SCHEMAS] : types.length ? [SCHEMAS, STANDARD_SCHEMAS, STANDARD_JSON_SCHEMAS] : [])
    .find((n) => names.includes(n) || types.includes(n)) ?? (types.length && names.includes("T") ? "T" : undefined);
  if (reserved) fail(`${source}: \`${reserved}\` is a name of the generated Effect adapter (gen/${name}.effect.vibe); name the definition otherwise`);

  const schemas = schemaLines(name, declared, foreignTypes, { foreignSuffix: ".effect.vibe" });
  const usesBigInt = schemas.hasBigInt || /\bbigint\b/.test(text);
  const pureHelpers = step ? [freeze, capture, cacheSet, prove, ...(usesBigInt ? [stringify] : [])] : [];
  const body = names.length || instances.length ? [
    `module pure {`,
    `  import * as M from "./${name}.ts"`,
    ...(step ? [`  import * as ${RUNTIME} from "./_machine.ts"`] : []),
    ...(types.length ? [`  import type { ${types.join(", ")} } from "./${name}.ts"`] : []),
    ...foreign.map((line) => `  ${line.replace(/;$/, "")}`),
    ...consts.map((c) => `${doc(c.doc)}\n  export const ${c.name}: ${c.type} = M.${c.name}`),
    ...instances.map((c) => `  /** @throws {never} */\n  export const ${held(c)}: ${c.type} = M.${c.name}`),
    ...funs.map(wrapper),
    ...(step ? [
      ...snapshotHelperLines(name, "  "),
      `  /** @throws {never} */`,
      `  export function ${prove}<A, B extends { readonly type: string }>(state: A, event: B): ${RUNTIME}.Proven<A, ${JSON.stringify(name)}, B> { return ${RUNTIME}.prove(${JSON.stringify(name)}, state, event) }`,
      ...(usesBigInt ? [
        `  /** @throws {never} */`,
        `  export function ${stringify}(value: unknown): string { return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) }`,
      ] : []),
    ] : []),
    `}`,
    `import { ${[...names, ...instances.map(held), ...pureHelpers].join(", ")} } from pure`,
    ...(names.length ? [`export { ${names.join(", ")} }`] : []),
  ] : [];

  const inputOf = (c: ParsedConst) => (declared.some((d) => d.name === `${c.type}Input` && d.shape.kind !== "instance") ? `adapter_schema_${c.type}Input` : undefined);
  const bound = instances.flatMap((c) => [
    `/** ${c.doc ? `${c.doc} ` : ""}The instance, the Schema of its input, as a type the events of its machine, and this package's filers of its receipts, for its kind's lowering. */`,
    `export const ${c.name}: ${RUNTIME}.Bound<T.${c.type}, ${inputOf(c) ? `typeof ${inputOf(c)}` : "undefined"}, ${step ? "T.Event" : "never"}, ${JSON.stringify(name)}> = { instance: ${held(c)}, input: ${inputOf(c) ?? "undefined"}, receipt: (effect, proof) => ${RUNTIME}.fileReceipt(${JSON.stringify(name)}, effect, proof), debt: (effect) => ${RUNTIME}.fileDebt(${JSON.stringify(name)}, effect) }`,
  ]);

  // In VibeLang plain functions, BigInt(s) is flagged as potentially throwing unless wrapped in try/catch.
  const vibeSchemaLines = schemas.lines.map((line) =>
    line.replaceAll("decode: (s) => BigInt(s)", "decode: (s) => { try { return BigInt(s); } catch { return 0n; } }"),
  );

  const out = [
    `// GENERATED from ${source} by vibestack/spec.ts. Do not edit: change the spec and run \`pnpm gen\`.`,
    `// gen/${name}.ts for Effect code: its definitions as functions that throw nothing${types.length ? ", a Schema for each of its types" : ""}${step ? ", and its state machine as typed failures and a service" : ""}.`,
    `export type * from "./${name}.ts"`,
    ...(types.length ? [`import type * as T from "./${name}.ts"`] : []),
    ...(step || instances.length ? [`import ${instances.length ? "" : "type "}* as ${RUNTIME} from "./_machine.ts"`] : []),
    ``,
    ...body,
    ...vibeSchemaLines,
    ...bound,
    ...(bound.length ? [``] : []),
  ];
  if (!step) return { beforeKey: [...out, ``].join("\n") };

  const typed = (typeText: string, otherwise: string) => (types.includes(typeText) ? `T.${typeText}` : otherwise);
  const state = typed(step.params[0].type, "Parameters<typeof step>[0]");
  const stepped = typed(step.returnType, "ReturnType<typeof step>");
  const sender = step.params[2] && typed(step.params[2].type, "Parameters<typeof step>[2]");
  const emits = step.returnType !== step.params[0].type;
  const admitted = consts.some((c) => c.name === "admits");
  const signed = (event: string) => (sender ? `, by: ${RUNTIME}.Sender<${admitted ? `(typeof admits)[${event}["type"]][number]` : sender}>` : "");
  const by = signed("E");
  const passed = sender ? ", by" : "";
  const guard = `, isCurrent?: (state: ${state}) => boolean`;
  const proven = (event: string) => `${RUNTIME}.Proven<${stepped}, ${JSON.stringify(name)}, ${event}>`;

  const beforeKey = [
    ...out,
    `import * as KeyValueStore from "effect/persistence/KeyValueStore"`,
    `import { PreventSchedulerYield } from "effect/References"`,
    ``,
    `/** The rules do not allow this event in this state${sender ? " from this sender" : ""}. */`,
    `export error Rejected { event: T.Event; state: ${state}${sender ? `; by: ${sender}` : ""} }`,
    `/** An untrusted value that is not an event. */`,
    `export error NotAnEvent { input: unknown }`,
    `/** An untrusted value that is not a state satisfying every \`always\` rule. */`,
    `export error NotAState { input: unknown }`,
    ...(sender ? [`/** An untrusted value that is not a sender. */`, `export error NotASender { input: unknown }`] : []),
    ``,
    `/** \`parseEvent\`, failing where it returns undefined. */`,
    `export effect function decodeEvent(input: unknown): T.Event!NotAnEvent {`,
    `  const event = parseEvent(input)`,
    `  if (event === undefined) throw new NotAnEvent({ input })`,
    `  return ${freeze}(event)`,
    `}`,
    ``,
    `/** \`parseState\`, failing where it returns undefined. */`,
    `export effect function decodeState(input: unknown): ${state}!NotAState {`,
    `  const parsed = parseState(input)`,
    `  if (parsed === undefined) throw new NotAState({ input })`,
    `  return ${freeze}(parsed)`,
    `}`,
    ...(sender ? [
      ``,
      `/** \`parseSender\`, failing where it returns undefined. */`,
      `export effect function decodeSender(input: unknown): ${sender}!NotASender {`,
      `  const parsed = parseSender(input)`,
      `  if (parsed === undefined) throw new NotASender({ input })`,
      `  return ${freeze}(parsed)`,
      `}`,
    ] : []),
    ``,
    `/** \`step\`, failing where \`enabled\` refuses the event instead of leaving the state unchanged. What it returns proves the event was accepted. */`,
    `export effect function apply<E extends T.Event>(current: ${state}, event: E${by}): ${proven("E")}!Rejected {`,
    `  if (!enabled(current, event${passed})) throw new Rejected({ event, state: current${passed} })`,
    `  return ${prove}(step(current, event${passed}), event)`,
    `}`,
    ``,
    `/** The state, and the one way to change it: an event the rules allow, applied before the next is looked at. */`,
    `export service Machine {`,
    `  static readonly key = `,
  ].join("\n");

  const afterKey = [
    ``,
    `  /** The state the Machine was made with, or the last one an event sent to it led to; then each one an event sent to it leads to. */`,
    `  readonly changes: Stream.Stream<${state}>`,
    `  /** The state as it is kept now. */`,
    `  get(): ${state}!!`,
    `  /** An event already parsed. An optional source check runs under the writer immediately before saving. A value from outside goes through \`receive\`. */`,
    `  send<E extends T.Event>(event: E${by}${guard}): ${proven("E")}!Rejected`,
    `  receive(input: unknown${signed("T.Event")}): ${proven("T.Event")}!(NotAnEvent | Rejected)`,
    `}`,
    ``,
    `effect function snapshot_machine_${name}<E>(load: () => ${state}!E, keep: (next: ${state}) => void!!, peek: () => ${state}!E): Machine.Shape!E {`,
    `  const shown = try SubscriptionRef.make(${capture}(try load()))`,
    `  effect function send<E extends T.Event>(event: E${by}${guard}): ${proven("E")}!Rejected {`,
    `    const input = ${capture}({ event${passed} })`,
    `    uninterruptible {`,
    `      return try SubscriptionRef.modifyEffect(shown, effect () => {`,
    `        const current = ${capture}(try orDie(load()))`,
    `        if (!enabled(current, input.event${sender ? ", input.by" : ""})) throw new Rejected({ ...input, state: current })`,
    `        const next = ${freeze}(step(current, input.event${sender ? ", input.by" : ""}))`,
    `        const nextState = ${emits ? "next.state" : "next"}`,
    `        const save = effect {`,
    `          if (isCurrent && !isCurrent(current)) throw new Rejected({ ...input, state: current })`,
    `          try keep(nextState)`,
    `        }`,
    `        try (isCurrent ? Effect.provideService(save, PreventSchedulerYield, true) : save)`,
    `        return [${freeze}(${prove}(next, input.event)), nextState] as const`,
    `      })`,
    `    }`,
    `  }`,
    `  return {`,
    `    changes: SubscriptionRef.changes(shown),`,
    `    effect get() { return ${capture}(try orDie(peek())) },`,
    `    send,`,
    `    effect receive(input: unknown${signed("T.Event")}) { return try send(try decodeEvent(input)${passed}) }`,
    `  }`,
    `}`,
    ``,
    `/**`,
    ` * A Machine over a state kept elsewhere: \`load\` reads it and \`keep\` writes it. Each event is applied to what \`load\``,
    ` * reads when it is sent, so that a state another writer kept since is stepped from, never written over, and the state`,
    ` * it leads to goes to \`keep\` before \`send\` returns. It fails as the first \`load\` does; where a later \`load\` fails`,
    ` * or \`keep\` dies, \`send\` dies and the state stays as it was. It never shares a state with its callers.`,
    ` */`,
    `export effect function machineOver<E>(load: () => ${state}!E, keep: (next: ${state}) => void!!): Machine.Shape!E {`,
    `  return try snapshot_machine_${name}(load, keep, load)`,
    `}`,
    ``,
    `/** A Machine in memory, from \`initial\` or a state \`decodeState\` returned. */`,
    `export function machine(start: ${state} = initial) {`,
    `  return Layer.effect(Machine, effect {`,
    `    const kept = try Ref.make(start === initial ? ${freeze}(start) : ${capture}(start))`,
    `    return try machineOver(() => Ref.get(kept), (next) => Ref.set(kept, next))`,
    `  })`,
    `}`,
    ``,
    `const ${storedCache} = new WeakMap<object, Map<string, { readonly raw: string; readonly state: ${state} }>>()`,
    ``,
    `/**`,
    ` * A Machine kept in the KeyValueStore under \`key\`, as JSON: each event is applied to what is stored there when it`,
    ` * is sent, read through \`decodeState\`, or to \`start\` where nothing is, so that a state another page or program`,
    ` * stored since is stepped from, never written over. What is stored and is not a state fails the layer with NotAState,`,
    ` * and a later \`send\` dies on it, so that it is never written over either. Each state an event leads to is stored`,
    ` * before \`send\` returns: where the store does not take it, \`send\` dies and the state stays as it was.`,
    ` */`,
    `export function stored(key: string, start: ${state} = initial) {`,
    `  return Layer.effect(Machine, effect {`,
    `    const store = try KeyValueStore.KeyValueStore`,
    `    const fallback = start === initial ? ${freeze}(start) : ${capture}(start)`,
    `    let entries = ${storedCache}.get(store)`,
    `    if (entries === undefined) {`,
    `      entries = new Map()`,
    `      ${storedCache}.set(store, entries)`,
    `    }`,
    `    const cache = entries`,
    `    let loadedRaw: string | undefined = undefined`,
    `    effect function readEntry() {`,
    `      const found = try store.get(key)`,
    `      if (found === undefined) {`,
    `        cache.delete(key)`,
    `        return { raw: undefined as string | undefined, state: fallback }`,
    `      }`,
    `      const cached = cache.get(key)`,
    `      if (cached !== undefined && cached.raw === found) {`,
    `        ${cacheSet}(cache, key, found, cached.state)`,
    `        return { raw: found as string | undefined, state: cached.state }`,
    `      }`,
    `      cache.delete(key)`,
    ...decodeStoredStateLines(storageCodec, freeze),
    `      ${cacheSet}(cache, key, found, decoded)`,
    `      return { raw: found as string | undefined, state: decoded }`,
    `    }`,
    `    effect function load() {`,
    `      const entry = try readEntry()`,
    `      loadedRaw = entry.raw`,
    `      return entry.state`,
    `    }`,
    `    effect function peek() {`,
    `      return (try readEntry()).state`,
    `    }`,
    `    effect function keep(next: ${state}) {`,
    `      const cached = cache.get(key)`,
    `      if (loadedRaw !== undefined && cached !== undefined && cached.raw === loadedRaw && Object.is(cached.state, next)) return`,
    `      const raw = ${storageCodec ? "encodeStoredState(next)" : usesBigInt ? `${stringify}(next)` : `JSON.stringify(next)`}`,
    `      if (loadedRaw !== undefined && loadedRaw === raw) {`,
    `        ${cacheSet}(cache, key, raw, next)`,
    `        return`,
    `      }`,
    `      try orDie(store.set(key, raw))`,
    `      loadedRaw = raw`,
    `      ${cacheSet}(cache, key, raw, next)`,
    `    }`,
    `    return try snapshot_machine_${name}(load, keep, peek)`,
    `  })`,
    `}`,
    ``,
  ].join("\n");
  return { beforeKey, afterKey };
}

export function effectAdapterVibe(name: string, source: string, text: string, namespace: string): string {
  name = adapterText(name);
  namespace = adapterText(namespace);
  text = adapterSource(text);
  const cacheKey = createHash("sha256").update(name).update("\0").update(source).update("\0").update(text).digest("hex");
  let entry = templateCache.get(cacheKey);
  if (entry === undefined) {
    entry = buildVibeTemplate(name, source, text);
    if (templateCache.size >= TEMPLATE_CACHE_LIMIT) {
      const oldest = templateCache.keys().next().value;
      if (oldest !== undefined) templateCache.delete(oldest);
    }
    templateCache.set(cacheKey, entry);
  }
  return entry.afterKey === undefined
    ? entry.beforeKey
    : `${entry.beforeKey}${JSON.stringify(`${namespace}/${source}#Machine`)}${entry.afterKey}`;
}

export function effectAdapter(name: string, source: string, text: string, namespace: string): string {
  return effectAdapterVibe(name, source, text, namespace);
}
