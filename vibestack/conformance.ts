// Runs the real application against its spec, with the generated module as the oracle (SPEC.md, "Conformance"):
// conform.ts runs it on each test/drivers/<name>.ts in the traces stage. Copied into gen/ as _conformance.ts for the
// types a driver is written to, so it imports nothing.

/** What the application did with an event. Anything else (a crash, a 500, a timeout) must throw. */
// eslint-disable-next-line no-control-regex
export function confText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function confSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const confValueIdFields = new Set(["tag", "type", "kind", "spec", "effect", "step", "id", "sender", "by", "key"])
const confValueSourceFields = new Set([])
export function confValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (confValueIdFields.has(field)) return confText(value)
    if (confValueSourceFields.has(field)) return confSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(confValue(item, depth + 1, seen, field))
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
      const clean = confText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (confValueIdFields.has(field) || confValueSourceFields.has(field)) ? field : clean
      const cleaned = confValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function confName(value: unknown): string {
  return typeof value === "string" ? confText(value) : ""
}

export type Outcome = "accepted" | "refused";

/** The only hand-written part: how to reach the real application. It may import the spec's types, never its code. */
export interface Driver<E, V> {
  /** Start from a fresh application: empty storage, nothing created. */
  reset(): void | Promise<void>;
  /**
   * Send `event` for the entity `key` through the application's own entry point, and say what it did. `by` is who
   * sent it, when the spec's transitions take a sender: sign in or open a session as them.
   */
  dispatch(key: string, event: E, by?: unknown): Outcome | Promise<Outcome>;
  /** What the application now holds or shows for `key`, read back through its own storage or interface. */
  observe(key: string): V | Promise<V>;
  /** Effects exposed by the application after its most recent dispatch, when it exposes them. */
  observeOutput?(key: string): unknown | Promise<unknown>;
  /**
   * The receipts the application filed for its most recent dispatch or receive for `key`, as `fileReceipt` and
   * `fileDebt` of gen/_machine.ts made them. With it, each must be a debt or the receipt of the event the spec accepted.
   */
  observeReceipts?(key: string): readonly Filed[] | Promise<readonly Filed[]>;
  /**
   * Send an untrusted `raw` value for `key` as the network would, through the decoding `dispatch` skips. With it, the
   * check sends each event malformed (refused, nothing changes) and with an extra field and fields that change on a
   * second read (the same as the clean event).
   */
  receive?(key: string, raw: unknown, by?: unknown): Outcome | Promise<Outcome>;
}

export type PathStrategy = "shortest" | "transitions" | "simple";

export interface ModelStep<S, E> {
  readonly before: S;
  readonly event: Sent<E>;
  readonly allowed: boolean;
  readonly after: S;
  readonly out?: unknown;
}

export interface ModelPath<S, E> {
  readonly description: string;
  readonly targetState: string;
  readonly steps: readonly ModelStep<S, E>[];
  readonly events: readonly Sent<E>[];
}

export interface PlanOptions<S, E> {
  readonly strategy?: PathStrategy;
  readonly stateKey?: (state: S) => string;
  readonly includeRefusals?: boolean;
  readonly maxStates?: number;
  readonly maxDepth?: number;
  readonly maxPaths?: number;
  readonly transitions?: readonly string[];
  readonly predicates?: Readonly<Record<string, (state: S) => boolean>>;
  readonly seedTraces?: readonly (readonly Sent<E>[])[];
  readonly hasOutput?: boolean;
}

export interface TransitionCoverage {
  readonly total: number;
  readonly accepted: readonly string[];
  readonly refused: readonly string[];
  readonly uncovered: readonly string[];
}

export interface ModelPlan<S, E> {
  readonly strategy: PathStrategy;
  readonly paths: readonly ModelPath<S, E>[];
  readonly prefixForTransition: ReadonlyMap<string, { readonly prefix: readonly Sent<E>[]; readonly event: Sent<E> }>;
  readonly coverage: {
    readonly states: number;
    readonly paths: number;
    readonly truncated: boolean;
    readonly transitions: TransitionCoverage;
  };
}

/** A receipt as the application filed it: for the accepted event of the transition `step`, or a debt, with `step` null. */
export interface Filed { readonly spec: string; readonly effect: string; readonly step: string | null; readonly event: unknown }

type StepOf<E> = E extends { readonly type: infer T extends string } ? T : string;

export interface Options<S, V, E = unknown> {
  /** What of the spec's state the driver can observe; without it, `observe` returns the whole state. */
  view?: (state: S) => V;
  /** Entities the walks interleave, so that one leaking into another shows; one key for an application of one. */
  keys?: string[];
  /**
   * At most this many random walks after the journeys, within the fixed profile (conform.ts); 0 runs the journeys
   * and model paths only, as a slow driver (a browser) should.
   */
  walks?: number;
  steps?: number;
  seed?: number;
  /** Deterministic model-based path strategy run before random walks; `false` disables generated paths. */
  paths?: PathStrategy | false;
  /** Optional state abstraction key for model path planning. */
  stateKey?: (state: S) => string;
  /** For a transition, the effects whose receipts each event of it the spec accepts files, once each; needs `observeReceipts`. */
  receipts?: { readonly [Step in StepOf<E>]?: readonly string[] };
}

/** What the generated `gen/<name>.ts` gives the check. */
export interface Oracle<S, E> {
  initial: S;
  enabled(state: S, event: E, by?: any): boolean;
  step(state: S, event: E, by?: any): S | { state: S; out: unknown };
  parseState(raw: unknown): S | undefined;
  parseEvent(raw: unknown): E | undefined;
  parseSender?(raw: unknown): unknown;
}

/**
 * What `pnpm check` found for one spec: the events the simulator took or tried a guard with, a shortest journey to
 * each `sometimes` rule, and where the state holds sets. An event that came from someone carries them as `by`.
 */
export interface Found<E> {
  spec: string;
  source: string;
  sender: boolean;
  events: Sent<E>[];
  journeys: { story: string; rule: string; events: Sent<E>[] }[];
  shape: ComparisonShape;
  outputShape?: ComparisonShape;
  traces?: Sent<E>[][];
  transitions?: string[];
}
export type Sent<E> = E & { by?: unknown };

/** Events sent to the application, each for one entity: what a failure carries and `replay` takes. */
export type Trace<E> = [key: string, sent: Sent<E>][];

/** A disagreement between the application and its spec, with the fewest events that show it, as data to save and replay. */
export class ConformanceError<E = unknown> extends Error {
  readonly trace: Trace<E>;
  readonly seed: number;
  /** The journey or walk that found it, or "replay". */
  readonly origin: string;
  constructor(message: string, trace: Trace<E>, seed: number, origin: string) {
    super(message);
    this.name = "ConformanceError";
    this.trace = trace;
    this.seed = seed;
    this.origin = origin;
  }
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const eventTypeOf = (sent: unknown): string => confText(String((sent as { type?: unknown })?.type ?? ""));

interface PreparedEvent<E> {
  readonly sent: Sent<E>;
  readonly raw: E;
  readonly by: unknown;
  readonly type: string;
  readonly key: string;
}

function prepareEvent<E>(sent: Sent<E>): PreparedEvent<E> {
  const { by, ...raw } = sent as Sent<E> & Record<string, unknown>;
  return { sent, raw: raw as E, by, type: eventTypeOf(sent), key: canonical(sent, "scalar") };
}

function isOutputEnvelope<S, E>(oracle: Oracle<S, E>, value: unknown): value is { state: S; out: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 2 && Object.hasOwn(record, "state") && Object.hasOwn(record, "out")
    && Array.isArray(record.out) && oracle.parseState(value) === undefined && oracle.parseState(record.state) !== undefined;
}

function applyPrepared<S, E>(
  oracle: Oracle<S, E>,
  before: S,
  item: PreparedEvent<E>,
  outputFlag: { value: boolean | undefined },
): ModelStep<S, E> {
  const result = oracle.step(before, item.raw, item.by);
  if (outputFlag.value === undefined) outputFlag.value = isOutputEnvelope(oracle, result);
  const emits = outputFlag.value;
  const after = emits ? (result as { state: S; out: unknown }).state : result as S;
  const out = emits ? (result as { state: S; out: unknown }).out : undefined;
  return { before, event: item.sent, allowed: true, after, ...(out !== undefined ? { out } : {}) };
}

function stepPrepared<S, E>(
  oracle: Oracle<S, E>,
  before: S,
  item: PreparedEvent<E>,
  outputFlag: { value: boolean | undefined },
): ModelStep<S, E> {
  if (!oracle.enabled(before, item.raw, item.by)) return { before, event: item.sent, allowed: false, after: before };
  return applyPrepared(oracle, before, item, outputFlag);
}

function orderEventsDiverse<E>(events: readonly Sent<E>[]): PreparedEvent<E>[] {
  const unique = new Map<string, PreparedEvent<E>>();
  for (const event of events) {
    const prepared = prepareEvent(event);
    if (!unique.has(prepared.key)) unique.set(prepared.key, prepared);
  }
  const sorted = [...unique.entries()].sort(([a], [b]) => compareText(a, b)).map(([, item]) => item);
  const buckets = new Map<string, PreparedEvent<E>[]>();
  for (const item of sorted) {
    const byKey = item.by === undefined ? "" : canonical(item.by, "scalar");
    const key = `${item.type}\0${byKey}`;
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
  }
  const ordered: PreparedEvent<E>[] = [];
  const groups = [...buckets.values()];
  for (let round = 0; ordered.length < sorted.length; round++) {
    for (const group of groups) if (round < group.length) ordered.push(group[round]!);
  }
  return ordered;
}

function describeSteps<S, E>(steps: readonly ModelStep<S, E>[]): string {
  if (!steps.length) return "initial";
  return steps.map((step) => `${eventTypeOf(step.event)}${step.allowed ? "" : " (refused)"}`).join(" -> ");
}

function deduplicateSpines<S, E>(spines: readonly { targetState: string; steps: readonly ModelStep<S, E>[] }[]): { targetState: string; steps: readonly ModelStep<S, E>[] }[] {
  const eventKeyCache = new WeakMap<object, string>();
  const keyOf = (event: Sent<E>): string => {
    if (event !== null && typeof event === "object") {
      let cached = eventKeyCache.get(event as object);
      if (cached === undefined) eventKeyCache.set(event as object, cached = canonical(event, "scalar"));
      return cached;
    }
    return canonical(event, "scalar");
  };
  const keyed = spines.map((spine) => {
    const keys = spine.steps.map((step) => keyOf(step.event));
    return { spine, keys, joined: keys.join("\0") };
  });
  keyed.sort((a, b) => b.keys.length - a.keys.length || compareText(a.joined, b.joined));
  const prefixes = new Set<string>();
  const kept: typeof keyed = [];
  for (const candidate of keyed) {
    if (prefixes.has(candidate.joined)) continue;
    kept.push(candidate);
    let prefix: string | undefined;
    for (const key of candidate.keys) {
      prefix = prefix === undefined ? key : `${prefix}\0${key}`;
      prefixes.add(prefix);
    }
    if (candidate.keys.length === 0) prefixes.add("");
  }
  return kept.map((entry) => entry.spine).reverse();
}

const MAX_CONCRETE_PER_ABSTRACT = 4;
const MAX_INLINE_REFUSALS = 64;

function collectSimpleSpines<S, E>(
  oracle: Oracle<S, E>,
  ordered: readonly PreparedEvent<E>[],
  isEnabledAt: (state: S, index: number) => boolean,
  abstractKeyOf: (state: S) => string,
  initialAbstract: string,
  maxDepth: number,
  maxPaths: number,
  outputFlag: { value: boolean | undefined },
): { spines: { targetState: string; steps: readonly ModelStep<S, E>[] }[]; truncated: boolean } {
  const simpleSpines: { targetState: string; steps: ModelStep<S, E>[] }[] = [];
  let truncated = false;
  const visit = (state: S, abstractKey: string, visited: Set<string>, steps: ModelStep<S, E>[]) => {
    if (simpleSpines.length >= maxPaths) { truncated = true; return; }
    let extended = false;
    if (steps.length < maxDepth) {
      const seenNext = new Set<string>();
      for (let idx = 0; idx < ordered.length; idx++) {
        if (!isEnabledAt(state, idx)) continue;
        const item = ordered[idx]!;
        const stepped = applyPrepared(oracle, state, item, outputFlag);
        const nextAbstract = abstractKeyOf(stepped.after);
        if (visited.has(nextAbstract)) continue;
        const dedup = `${item.type}\0${nextAbstract}`;
        if (seenNext.has(dedup)) continue;
        seenNext.add(dedup);
        extended = true;
        visited.add(nextAbstract);
        steps.push(stepped);
        visit(stepped.after, nextAbstract, visited, steps);
        steps.pop();
        visited.delete(nextAbstract);
        if (simpleSpines.length >= maxPaths) { truncated = true; return; }
      }
    }
    if (!extended && steps.length > 0) simpleSpines.push({ targetState: abstractKey, steps: [...steps] });
  };
  visit(oracle.initial, initialAbstract, new Set([initialAbstract]), []);
  return { spines: deduplicateSpines(simpleSpines), truncated };
}

function attachInlineRefusals<S, E>(
  initial: S,
  ordered: readonly PreparedEvent<E>[],
  rawSpines: readonly { targetState: string; steps: readonly ModelStep<S, E>[] }[],
  isEnabledAt: (state: S, index: number) => boolean,
  modeKeyOf: (state: S) => string,
  includeRefusals: boolean,
): ModelPath<S, E>[] {
  const emittedRefusedTypes = new Set<string>();
  const emittedModeRefusals = new Set<string>();
  let totalRefusals = 0;

  const refusalsAt = (state: S): ModelStep<S, E>[] => {
    if (!includeRefusals || totalRefusals >= MAX_INLINE_REFUSALS) return [];
    const mode = modeKeyOf(state);
    const chosen: ModelStep<S, E>[] = [];
    const seenTypesHere = new Set<string>();
    const candidates: ModelStep<S, E>[] = [];
    for (let idx = 0; idx < ordered.length; idx++) {
      if (isEnabledAt(state, idx)) continue;
      const item = ordered[idx]!;
      if (seenTypesHere.has(item.type)) continue;
      const modePair = `${mode}\0${item.type}`;
      if (emittedRefusedTypes.has(item.type) && emittedModeRefusals.has(modePair)) continue;
      seenTypesHere.add(item.type);
      candidates.push({ before: state, event: item.sent, allowed: false, after: state });
    }
    candidates.sort((a, b) => Number(emittedRefusedTypes.has(eventTypeOf(a.event))) - Number(emittedRefusedTypes.has(eventTypeOf(b.event))));
    for (const stepped of candidates) {
      if (totalRefusals >= MAX_INLINE_REFUSALS) break;
      const type = eventTypeOf(stepped.event);
      emittedRefusedTypes.add(type);
      emittedModeRefusals.add(`${mode}\0${type}`);
      chosen.push(stepped);
      totalRefusals++;
    }
    return chosen;
  };

  return rawSpines.map((spine) => {
    const steps: ModelStep<S, E>[] = [];
    steps.push(...refusalsAt(initial));
    for (const step of spine.steps) {
      steps.push(step);
      steps.push(...refusalsAt(step.after));
    }
    return {
      description: describeSteps(steps),
      targetState: spine.targetState,
      steps,
      events: steps.map((step) => step.event),
    };
  });
}

function prioritizeSpines<S, E>(
  spines: readonly { targetState: string; steps: readonly ModelStep<S, E>[] }[],
  maxPaths: number,
  priorityTargets: ReadonlySet<string>,
): { targetState: string; steps: readonly ModelStep<S, E>[] }[] {
  const selected: { targetState: string; steps: readonly ModelStep<S, E>[] }[] = [];
  const chosen = new Set<number>();
  const coveredTypes = new Set<string>();
  const coveredTargets = new Set<string>();

  for (const [index, spine] of spines.entries()) {
    if (selected.length >= maxPaths) return selected;
    const addsType = spine.steps.some((step) => step.allowed && !coveredTypes.has(eventTypeOf(step.event)));
    if (!addsType) continue;
    chosen.add(index);
    selected.push(spine);
    for (const step of spine.steps) if (step.allowed) coveredTypes.add(eventTypeOf(step.event));
    coveredTargets.add(spine.targetState);
  }
  for (const [index, spine] of spines.entries()) {
    if (selected.length >= maxPaths) return selected;
    if (chosen.has(index) || !priorityTargets.has(spine.targetState) || coveredTargets.has(spine.targetState)) continue;
    chosen.add(index);
    selected.push(spine);
    coveredTargets.add(spine.targetState);
  }
  for (const [index, spine] of spines.entries()) {
    if (selected.length >= maxPaths) break;
    if (chosen.has(index)) continue;
    selected.push(spine);
  }
  return selected;
}

function createPlanStateCache<S, E>(
  oracle: Oracle<S, E>,
  ordered: readonly PreparedEvent<E>[],
  options: PlanOptions<S, E>,
) {
  const probeCount = Math.min(48, ordered.length);
  const predicateEntries = Object.entries(options.predicates ?? {}).sort(([a], [b]) => compareText(a, b));
  const indicesByType = new Map<string, number[]>();
  for (const [idx, { type }] of ordered.entries()) {
    const list = indicesByType.get(type);
    if (list) list.push(idx);
    else indicesByType.set(type, [idx]);
  }
  const typeIndexGroups = [...indicesByType.keys()].sort(compareText).map((name) => indicesByType.get(name)!);
  const objMasks = new WeakMap<object, Uint8Array>();
  const primMasks = new Map<unknown, Uint8Array>();
  const maskFor = (state: S): Uint8Array => {
    if (state !== null && typeof state === "object") {
      let mask = objMasks.get(state as object);
      if (!mask) objMasks.set(state as object, mask = new Uint8Array(ordered.length));
      return mask;
    }
    let mask = primMasks.get(state);
    if (!mask) primMasks.set(state, mask = new Uint8Array(ordered.length));
    return mask;
  };
  const isEnabledAt = (state: S, index: number, mask = maskFor(state)): boolean => {
    const cached = mask[index];
    if (cached !== 0) return cached === 2;
    const item = ordered[index]!;
    const ok = oracle.enabled(state, item.raw, item.by);
    mask[index] = ok ? 2 : 1;
    return ok;
  };
  const objModeKey = new WeakMap<object, string>();
  const primModeKey = new Map<unknown, string>();
  const modeKeyOf = (state: S): string => {
    const isObj = state !== null && typeof state === "object";
    const cached = isObj ? objModeKey.get(state as object) : primModeKey.get(state);
    if (cached !== undefined) return cached;
    const mask = maskFor(state);
    let key = "";
    for (const group of typeIndexGroups) {
      let any = false;
      for (const idx of group) {
        if (isEnabledAt(state, idx, mask)) { any = true; break; }
      }
      key += any ? "1" : "0";
    }
    if (isObj) objModeKey.set(state as object, key);
    else primModeKey.set(state, key);
    return key;
  };
  const objAbstractKey = new WeakMap<object, string>();
  const primAbstractKey = new Map<unknown, string>();
  const abstractKeyOf = (state: S): string => {
    const isObj = state !== null && typeof state === "object";
    const cached = isObj ? objAbstractKey.get(state as object) : primAbstractKey.get(state);
    if (cached !== undefined) return cached;
    let key: string;
    if (options.stateKey) {
      key = options.stateKey(state);
    } else {
      const mask = maskFor(state);
      let enabledBits = "";
      for (let idx = 0; idx < probeCount; idx++) enabledBits += isEnabledAt(state, idx, mask) ? "1" : "0";
      if (!predicateEntries.length) key = enabledBits;
      else {
        const predBits = predicateEntries.map(([, fn]) => (fn(state) ? "1" : "0")).join("");
        key = `${enabledBits}|${predBits}`;
      }
    }
    if (isObj) objAbstractKey.set(state as object, key);
    else primAbstractKey.set(state, key);
    return key;
  };
  return { maskFor, isEnabledAt, modeKeyOf, abstractKeyOf };
}

export function planModel<S, E>(
  oracle: Oracle<S, E>,
  events: readonly Sent<E>[],
  shape: ComparisonShape = "scalar",
  options: PlanOptions<S, E> = {},
): ModelPlan<S, E> {
  const strategy: PathStrategy = options.strategy ?? "transitions";
  const includeRefusals = options.includeRefusals ?? strategy === "transitions";
  const maxStates = options.maxStates ?? 256;
  const maxDepth = options.maxDepth ?? 12;
  const maxPaths = options.maxPaths ?? 64;
  for (const [name, count] of Object.entries({ maxStates, maxDepth, maxPaths })) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`model plan ${name} must be a nonnegative safe integer`);
  }
  const ordered = orderEventsDiverse(events);
  const allTransitions = [...new Set([...(options.transitions ?? []), ...ordered.map((item) => item.type)])].sort(compareText);
  if (!ordered.length || maxStates === 0 || maxPaths === 0) {
    return {
      strategy,
      paths: [],
      prefixForTransition: new Map(),
      coverage: {
        states: 1,
        paths: 0,
        truncated: ordered.length > 0,
        transitions: { total: allTransitions.length, accepted: [], refused: [], uncovered: allTransitions },
      },
    };
  }

  const outputFlag: { value: boolean | undefined } = { value: options.hasOutput };
  const { maskFor, isEnabledAt, modeKeyOf, abstractKeyOf } = createPlanStateCache(oracle, ordered, options);

  interface Node {
    concreteKey: string;
    abstractKey: string;
    state: S;
    steps: ModelStep<S, E>[];
    pathKey: string;
  }

  const initialAbstract = abstractKeyOf(oracle.initial);
  const nodes: Node[] = [{
    concreteKey: canonical(oracle.initial, shape),
    abstractKey: initialAbstract,
    state: oracle.initial,
    steps: [],
    pathKey: "",
  }];
  const nodeByPath = new Map<string, number>([["", 0]]);
  const seenConcrete = new Set<string>(nodes.map((node) => node.concreteKey));
  const abstractCount = new Map<string, number>([[initialAbstract, 1]]);
  const abstractFirst = new Map<string, number>([[initialAbstract, 0]]);
  const acceptedByType = new Map<string, { nodeIndex: number; step: ModelStep<S, E> }>();
  const refusedByType = new Map<string, { nodeIndex: number; step: ModelStep<S, E> }>();
  let truncated = false;

  const inspectRefusals = (nodeIndex: number) => {
    const node = nodes[nodeIndex]!;
    const mask = maskFor(node.state);
    for (const [idx, item] of ordered.entries()) {
      if (refusedByType.has(item.type)) continue;
      if (isEnabledAt(node.state, idx, mask)) continue;
      refusedByType.set(item.type, { nodeIndex, step: { before: node.state, event: item.sent, allowed: false, after: node.state } });
    }
  };

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const mask = maskFor(node.state);
    const expanded = new Set<string>();
    for (const [idx, item] of ordered.entries()) {
      if (!isEnabledAt(node.state, idx, mask)) {
        if (!refusedByType.has(item.type)) {
          refusedByType.set(item.type, { nodeIndex: i, step: { before: node.state, event: item.sent, allowed: false, after: node.state } });
        }
        continue;
      }
      const stepped = applyPrepared(oracle, node.state, item, outputFlag);
      if (!acceptedByType.has(item.type)) acceptedByType.set(item.type, { nodeIndex: i, step: stepped });
      if (node.steps.length >= maxDepth) continue;
      const nextConcrete = canonical(stepped.after, shape);
      if (seenConcrete.has(nextConcrete)) continue;
      const nextAbstract = abstractKeyOf(stepped.after);
      const edgeKey = `${item.type}\0${nextAbstract}`;
      if (expanded.has(edgeKey)) continue;
      expanded.add(edgeKey);
      const count = abstractCount.get(nextAbstract) ?? 0;
      if (count >= MAX_CONCRETE_PER_ABSTRACT) continue;
      if (nodes.length >= maxStates) { truncated = true; continue; }
      seenConcrete.add(nextConcrete);
      abstractCount.set(nextAbstract, count + 1);
      const nextIndex = nodes.length;
      const pathKey = node.pathKey ? `${node.pathKey}\0${item.key}` : item.key;
      nodes.push({
        concreteKey: nextConcrete,
        abstractKey: nextAbstract,
        state: stepped.after,
        steps: [...node.steps, stepped],
        pathKey,
      });
      if (!nodeByPath.has(pathKey)) nodeByPath.set(pathKey, nextIndex);
      if (!abstractFirst.has(nextAbstract)) abstractFirst.set(nextAbstract, nextIndex);
    }
  }

  for (const seedTrace of options.seedTraces ?? []) {
    let state = oracle.initial;
    const prefix: ModelStep<S, E>[] = [];
    let prefixKey = "";
    for (const sent of seedTrace) {
      const item = prepareEvent(sent);
      const stepped = stepPrepared(oracle, state, item, outputFlag);
      if (!stepped.allowed) break;
      const existingAccepted = acceptedByType.get(item.type);
      if (!existingAccepted || prefix.length < nodes[existingAccepted.nodeIndex]!.steps.length) {
        let hostIndex = nodeByPath.get(prefixKey);
        if (hostIndex === undefined) {
          hostIndex = nodes.length;
          nodes.push({
            concreteKey: canonical(state, shape),
            abstractKey: abstractKeyOf(state),
            state,
            steps: [...prefix],
            pathKey: prefixKey,
          });
          nodeByPath.set(prefixKey, hostIndex);
        }
        acceptedByType.set(item.type, { nodeIndex: hostIndex, step: stepped });
      }
      prefix.push(stepped);
      prefixKey = prefixKey ? `${prefixKey}\0${item.key}` : item.key;
      state = stepped.after;
      const nextAbstract = abstractKeyOf(state);
      if (!abstractFirst.has(nextAbstract)) {
        const idx = nodes.length;
        nodes.push({
          concreteKey: canonical(state, shape),
          abstractKey: nextAbstract,
          state,
          steps: [...prefix],
          pathKey: prefixKey,
        });
        if (!nodeByPath.has(prefixKey)) nodeByPath.set(prefixKey, idx);
        abstractFirst.set(nextAbstract, idx);
        inspectRefusals(idx);
      }
    }
  }

  let rawSpines: { targetState: string; steps: readonly ModelStep<S, E>[] }[];
  if (strategy === "simple") {
    const simple = collectSimpleSpines(oracle, ordered, isEnabledAt, abstractKeyOf, initialAbstract, maxDepth, maxPaths, outputFlag);
    rawSpines = simple.spines;
    truncated ||= simple.truncated;
  } else {
    const candidates: { targetState: string; steps: readonly ModelStep<S, E>[] }[] = [];
    for (const nodeIndex of abstractFirst.values()) {
      const node = nodes[nodeIndex]!;
      if (node.steps.length > 0) candidates.push({ targetState: node.abstractKey, steps: node.steps });
    }
    if (strategy === "transitions") {
      for (const { nodeIndex, step } of acceptedByType.values()) {
        const host = nodes[nodeIndex]!;
        candidates.push({ targetState: abstractKeyOf(step.after), steps: [...host.steps, step] });
      }
      for (const { nodeIndex } of refusedByType.values()) {
        const host = nodes[nodeIndex]!;
        if (host.steps.length > 0) candidates.push({ targetState: host.abstractKey, steps: host.steps });
      }
    }
    rawSpines = deduplicateSpines(candidates);
    if (!rawSpines.length && includeRefusals && refusedByType.size > 0) {
      rawSpines = [{ targetState: initialAbstract, steps: [] }];
    }
  }

  if (rawSpines.length > maxPaths) {
    const refusalTargets = new Set([...refusedByType.values()].map(({ nodeIndex }) => nodes[nodeIndex]!.abstractKey));
    rawSpines = strategy === "transitions" ? prioritizeSpines(rawSpines, maxPaths, refusalTargets) : rawSpines.slice(0, maxPaths);
    truncated = true;
  }

  const paths = attachInlineRefusals(oracle.initial, ordered, rawSpines, isEnabledAt, modeKeyOf, includeRefusals);
  const prefixForTransition = new Map<string, { readonly prefix: readonly Sent<E>[]; readonly event: Sent<E> }>();
  for (const [type, { nodeIndex, step }] of acceptedByType) {
    prefixForTransition.set(type, { prefix: nodes[nodeIndex]!.steps.map((s) => s.event), event: step.event });
  }

  const accepted = [...new Set(paths.flatMap((p) => p.steps.filter((s) => s.allowed).map((s) => eventTypeOf(s.event))))].sort(compareText);
  const refused = [...new Set(paths.flatMap((p) => p.steps.filter((s) => !s.allowed).map((s) => eventTypeOf(s.event))))].sort(compareText);
  const uncovered = allTransitions.filter((t) => !accepted.includes(t));

  return {
    strategy,
    paths,
    prefixForTransition,
    coverage: {
      states: abstractFirst.size,
      paths: paths.length,
      truncated,
      transitions: { total: allTransitions.length, accepted, refused, uncovered },
    },
  };
}

interface PrecomputedStep<S, E> {
  event: E;
  allowed: boolean;
  after: S;
  out?: unknown;
}

function validateSent<S, E>(oracle: Oracle<S, E>, found: Found<E>, sent: Sent<E>): { event: E; by: unknown } | string {
  const { by, ...raw } = sent as Sent<E> & Record<string, unknown>;
  const event = oracle.parseEvent(raw);
  if (event === undefined) return `${show(raw)} is not an event of the spec`;
  if (found.sender ? by === undefined || !oracle.parseSender || oracle.parseSender(by) === undefined : by !== undefined)
    return found.sender ? "the event needs a valid sender" : "the spec's events have no sender";
  return { event, by };
}

/**
 * Run the journeys, deterministic model-based paths, probes of a driver that can `receive`, then seeded random walks;
 * throw a ConformanceError at the first disagreement, shrunk to the fewest events that show it, or an Error at the
 * first probe that fails.
 */
export async function check<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, driver: Driver<E, V>, options: Options<S, V, E> = {}) {
  const { differ, run, fail, seen, outcomes, acceptedTransitions, refusedTransitions, filed, filesOf, keys, walks, steps, seed } = runner(oracle, found, driver, options);
  const firstKey = keys[0]!; // runner refuses an empty list of keys
  const ranTraces = new Set<string>();
  const validatedCache = new Map<Sent<E>, { event: E; by: unknown } | string>();
  const validatedOf = (sent: Sent<E>) => {
    let cached = validatedCache.get(sent);
    if (cached === undefined) validatedCache.set(sent, cached = validateSent(oracle, found, sent));
    return cached;
  };
  for (const j of found.journeys) {
    const trace: Trace<E> = j.events.map((e) => [firstKey, e]);
    ranTraces.add(canonical(j.events, "scalar"));
    const why = await differ(trace);
    if (why) await fail(`journey "${j.story}" / "${j.rule}"`, trace, why);
  }
  const plan = options.paths === false ? undefined : planModel(oracle, found.events, found.shape, {
    strategy: options.paths ?? "transitions",
    stateKey: options.stateKey,
    transitions: found.transitions,
    hasOutput: !!found.outputShape,
    seedTraces: [...found.journeys.map((j) => j.events), ...(found.traces ?? [])],
  });
  const checkOutputs = Boolean(found.outputShape && driver.observeOutput);
  let executedPlans = 0;
  for (const modelPath of plan?.paths ?? []) {
    const key = canonical(modelPath.events, "scalar");
    if (ranTraces.has(key)) continue;
    ranTraces.add(key);
    executedPlans++;
    const trace: Trace<E> = modelPath.events.map((e) => [firstKey, e]);
    const precomputed: (PrecomputedStep<S, E> | undefined)[] = modelPath.steps.map((step) => {
      if (!step.allowed && checkOutputs && step.out === undefined) return undefined;
      const parsed = validatedOf(step.event);
      if (typeof parsed === "string") return undefined;
      return { event: parsed.event, allowed: step.allowed, after: step.after, out: step.out };
    });
    const why = await differ(trace, precomputed);
    if (why) await fail(`model path "${modelPath.description}"`, trace, why);
  }
  const probes = driver.receive ? await probe(oracle, found, driver, firstKey, run, options.view, plan?.prefixForTransition, filesOf, filed) : 0;
  const preparedWalkEvents = found.events.map((sent) => {
    const { by, ...event } = sent as Sent<E> & Record<string, unknown>;
    return { sent, event: event as E, by, parsed: validatedOf(sent) };
  });
  type WalkItem = (typeof preparedWalkEvents)[number];
  const objAllowed = new WeakMap<object, { list: WalkItem[]; set: Set<WalkItem> }>();
  const primAllowed = new Map<unknown, { list: WalkItem[]; set: Set<WalkItem> }>();
  const allowedForState = (state: S) => {
    const isObj = state !== null && typeof state === "object";
    let entry = isObj ? objAllowed.get(state as object) : primAllowed.get(state);
    if (!entry) {
      const list = preparedWalkEvents.filter(({ event, by }) => oracle.enabled(state, event, by));
      entry = { list, set: new Set(list) };
      if (isObj) objAllowed.set(state as object, entry);
      else primAllowed.set(state, entry);
    }
    return entry;
  };
  const random = rng(seed);
  for (let w = 0; w < walks; w++) {
    const model = new Map<string, S>();
    const trace: Trace<E> = [];
    const precomputed: PrecomputedStep<S, E>[] = [];
    for (let i = 0; i < steps; i++) {
      const key = keys[Math.floor(random() * keys.length)]!;
      const state = model.get(key) ?? oracle.initial;
      const { list: allowedList, set: allowedSet } = allowedForState(state);
      const fromAllowed = allowedList.length > 0 && random() < 0.75;
      const pool = fromAllowed ? allowedList : preparedWalkEvents;
      const picked = pool[Math.floor(random() * pool.length)]!;
      trace.push([key, picked.sent]);
      if (typeof picked.parsed === "string") throw new Error(picked.parsed);
      const allowed = fromAllowed || allowedSet.has(picked);
      const result = oracle.step(state, picked.parsed.event, picked.parsed.by);
      const { state: after, out } = found.outputShape ? result as { state: S; out: unknown } : { state: result as S, out: undefined };
      model.set(key, after);
      precomputed.push({ event: picked.parsed.event, allowed, after, out });
    }
    const why = await differ(trace, precomputed);
    if (why) await fail(`walk ${w + 1} of seed ${seed}`, trace, why);
  }

  const knownTransitions = [...new Set([...(found.transitions ?? []), ...found.events.map(eventTypeOf)])].sort(compareText);
  const accepted = [...acceptedTransitions].sort(compareText);
  const refused = [...refusedTransitions].sort(compareText);
  const coverage: TransitionCoverage = {
    total: knownTransitions.length,
    accepted,
    refused,
    uncovered: knownTransitions.filter((t) => !acceptedTransitions.has(t)),
  };

  return {
    plans: executedPlans,
    journeys: found.journeys.length,
    probes,
    walks,
    observed: seen.size,
    outcomes: [...outcomes],
    coverage,
    effects: found.outputShape ? driver.observeOutput ? "checked" : "not observed" : "none",
    receipts: driver.observeReceipts ? filed.count : undefined,
  };
}

/**
 * Run exactly `trace`, saved as `from`, through the application; throw a ConformanceError if it still disagrees, and
 * an Error if it holds an event the spec no longer has, which only a person can bring up to date or delete.
 */
export async function replay<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, driver: Driver<E, V>, trace: Trace<E>, options: Options<S, V, E> = {}, from = "a saved trace") {
  const gone = trace.find(([, { by, ...event }]) => oracle.parseEvent(event) === undefined || (found.sender ? oracle.parseSender?.(by) === undefined : by !== undefined));
  if (gone) throw new Error(`the spec has outgrown ${from}: ${show(gone[1])} is not one of its events now; bring the trace up to date, or delete it`);
  const why = await runner(oracle, found, driver, options).differ(trace);
  if (why) throw new ConformanceError(`conformance to ${found.source}: ${from}, replayed, ${trace.length} events:\n${lines(trace)}\n${why}`, trace, options.seed ?? 1, "replay");
}

/**
 * Each kind of event, after the shortest journey prefix that allows it: malformed, it must be refused and change
 * nothing; with an extra field and fields that change on a second read, it must do what the clean event does, as
 * the application copies what it decodes (SPEC.md, "Using the generated code"). Returns how many were sent.
 */
async function probe<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, driver: Driver<E, V>, key: string,
  run: (trace: Trace<E>) => Promise<Map<string, S> | string>, view: ((state: S) => V) | undefined,
  prefixForTransition: ReadonlyMap<string, { readonly prefix: readonly Sent<E>[]; readonly event: Sent<E> }> | undefined,
  filesOf: (step: string) => readonly string[] | undefined, filed: { count: number }) {
  const prefixes: Sent<E>[][] = [[], ...found.journeys.flatMap((j) => j.events.map((_, i) => j.events.slice(0, i + 1)))];
  const after = (prefix: Sent<E>[]) => prefix.reduce<S>((s, { by, ...e }) => { const t = transition(oracle, found, s, e, by); return typeof t === "string" ? s : t.after; }, oracle.initial);
  let sent = 0;
  const typeOf = (e: unknown) => (e as { type: string }).type;
  for (const type of new Set(found.events.map(typeOf))) {
    const planned = prefixForTransition?.get(type);
    const samples = found.events.filter((e) => typeOf(e) === type);
    const [prefix, sample] = planned
      ? [[...planned.prefix], planned.event] as const
      : prefixes.flatMap((p) => samples.filter(({ by, ...e }) => oracle.enabled(after(p), e as E, by)).map((e) => [p, e] as const))[0] ?? [[], samples[0]] as const;
    const { by, ...event } = sample as Sent<E> & Record<string, unknown>;
    const model = await run(prefix.map((e) => [key, e]));
    if (typeof model === "string") throw new Error(`conformance to ${found.source}: before probing ${type}: ${model}`);
    let state: S = model.get(key)!;
    const fields = Object.keys(event).filter((f) => f !== "type");
    const malformed = [{ ...event, type: `${type}?` }, ...fields.flatMap((f) => [{ ...event, [f]: 1.5 }, { ...event, [f]: 2 ** 53 }, Object.fromEntries(Object.entries(event).filter(([g]) => g !== f))])];
    const read = new Set<string>();
    const sly = Object.defineProperties({ ...event, unexpected: "ignored" }, Object.fromEntries(fields.map((f) => [f, {
      enumerable: true, get: () => read.has(f) ? changed(event[f]) : (read.add(f), event[f]),
    }])));
    for (const raw of [...malformed.filter((raw) => oracle.parseEvent(raw) === undefined), sly]) {
      const at = `conformance to ${found.source}: probe ${raw === sly ? `${show(event)} with an extra field and fields that change when read again` : show(raw)}, after ${prefix.length} events of a journey`;
      const expected = raw === sly ? transition(oracle, found, state, event, by) : { event: event as E, allowed: false, after: state };
      if (typeof expected === "string") throw new Error(`${at}: ${expected}`);
      let did: unknown;
      try { did = await driver.receive!(key, raw, by); } catch (error) { throw new Error(`${at}: the application failed: ${error instanceof Error ? error.message : show(error)}`, { cause: error }); }
      sent++;
      if (did !== (expected.allowed ? "accepted" : "refused")) throw new Error(`${at}: the application ${show(did)} it, where the spec ${expected.allowed ? "accepts" : "refuses"} it`);
      if (driver.observeReceipts) {
        const receipts = await driver.observeReceipts(key), problem = receiptProblem(oracle, found, expected.event, expected.allowed, receipts, filesOf(type));
        if (problem) throw new Error(`${at}: ${problem}`);
        filed.count += (receipts as unknown[]).length;
      }
      const problem = compareObservation(oracle, found, expected.after, await driver.observe(key), view);
      if (problem) throw new Error(`${at}: ${key} ${problem}`);
      state = expected.after;
    }
  }
  return sent;
}

/** A value that is not `x`, as a field read a second time gives it. */
const changed = (x: unknown) => typeof x === "number" ? x + 1_000_000 : typeof x === "string" ? `${x}?` : typeof x === "boolean" ? !x : undefined;

const lines = <E>(trace: Trace<E>) => trace.map(([k, e]) => `  ${k} ${show(e)}`).join("\n");

/** What `check` and `replay` share: running a trace through the driver beside the oracle, and shrinking one that disagrees. */
function runner<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, driver: Driver<E, V>, options: Options<S, V, E>) {
  const { view, keys = ["a", "b"], walks = 1, steps = 20, seed = 1 } = options;
  if (!found.events.length) throw new Error(`the simulator found no events of ${found.source}`);
  if (!keys.length || keys.some((key) => typeof key !== "string" || !key) || new Set(keys).size !== keys.length) throw new Error("conformance keys must be distinct nonempty strings");
  for (const [name, count] of Object.entries({ walks, steps, seed })) if (!Number.isSafeInteger(count) || count < 0) throw new Error(`conformance ${name} must be a nonnegative safe integer`);
  const wanted: Readonly<Record<string, readonly string[] | undefined>> | undefined = options.receipts;
  if (wanted && !driver.observeReceipts) throw new Error("conformance receipts needs a driver with observeReceipts");
  for (const [step, effects] of Object.entries(wanted ?? {})) {
    if (found.transitions && !found.transitions.includes(step)) throw new Error(`conformance receipts names ${show(step)}, which is not a transition of ${found.spec}`);
    if (effects !== undefined && (!Array.isArray(effects) || effects.some((effect) => typeof effect !== "string"))) throw new Error(`conformance receipts of ${step} must be a list of effect names`);
  }
  /** The effects each accepted event of the transition `step` files, by `options.receipts`; an own name alone, so a transition named as one of Object's members has none. */
  const filesOf = (step: string) => wanted && Object.hasOwn(wanted, step) ? wanted[step] : undefined;
  const seen = new Set<string>();
  const filed = { count: 0 };
  const outcomes = new Set<Outcome>();
  const acceptedTransitions = new Set<string>();
  const refusedTransitions = new Set<string>();

  /** The first way the application differs from the spec along `trace`, or else the spec's state of each key after it. */
  const run = async (trace: Trace<E>, precomputed?: readonly (PrecomputedStep<S, E> | undefined)[]): Promise<Map<string, S> | string> => {
    await driver.reset();
    const model = new Map<string, S>();
    const expectedCanonical = new Map<string, string>();
    const obsShape = view ? "scalar" : found.shape;
    const initialWant = canonical(view ? view(oracle.initial) : oracle.initial, obsShape);
    for (const key of keys) {
      const raw = await driver.observe(key);
      const { problem } = compareObservationWithCanonical(oracle, found, oracle.initial, raw, view, initialWant);
      if (problem) return `initial ${key}: ${problem}`;
      model.set(key, oracle.initial);
      expectedCanonical.set(key, initialWant);
    }
    for (const [i, [key, sent]] of trace.entries()) {
      const at = `event ${i + 1}, ${key} ${show(sent)}`;
      if (!model.has(key)) return `${at}: unknown entity key ${show(key)} (driver keys: ${show(keys)})`;
      const { by, ...rawEvent } = sent as Sent<E> & Record<string, unknown>;
      const before = model.get(key)!;
      const cached = precomputed?.[i];
      const applied = cached ?? transition(oracle, found, before, rawEvent, by);
      if (typeof applied === "string") return `${at}: ${applied}`;
      const { event, allowed, after, out } = applied;
      const did = await driver.dispatch(key, event, by);
      if (did !== "accepted" && did !== "refused") return `${at}: dispatch returned ${show(did)}; it returns "accepted" or "refused" and throws otherwise`;
      outcomes.add(did);
      if (allowed !== (did === "accepted")) return `${at}: the spec ${allowed ? "allows" : "refuses"} it, the application ${did} it`;
      if (allowed) acceptedTransitions.add(eventTypeOf(event));
      else refusedTransitions.add(eventTypeOf(event));
      if (found.outputShape && driver.observeOutput) {
        const actual = await driver.observeOutput(key);
        if (canonical(actual, found.outputShape) !== canonical(out, found.outputShape)) return `${at}: emitted effects differ from the spec`;
      }
      if (driver.observeReceipts) {
        const receipts = await driver.observeReceipts(key);
        const problem = receiptProblem(oracle, found, event, allowed, receipts, filesOf(eventTypeOf(event)));
        if (problem) return `${at}: ${problem}`;
        filed.count += (receipts as unknown[]).length;
      }
      if (after !== before) {
        model.set(key, after);
        expectedCanonical.delete(key);
      }
      for (const [k, state] of model) {
        const raw = await driver.observe(k);
        let want = expectedCanonical.get(k);
        if (want === undefined) {
          want = canonical(view ? view(state) : state, obsShape);
          expectedCanonical.set(k, want);
        }
        const { problem, have } = compareObservationWithCanonical(oracle, found, state, raw, view, want);
        if (problem) return `${at}: ${k} ${problem}`;
        seen.add(have!);
      }
    }
    return model;
  };
  const differ = async (trace: Trace<E>, precomputed?: readonly (PrecomputedStep<S, E> | undefined)[]) => { const r = await run(trace, precomputed); return typeof r === "string" ? r : undefined; };
  const fail = async (what: string, trace: Trace<E>, initialWhy?: string) => {
    let why = initialWhy;
    for (let i = trace.length - 1; i >= 0; i--) {
      const shorter = trace.toSpliced(i, 1);
      const nextWhy = await differ(shorter);
      if (nextWhy) { trace = shorter; why = nextWhy; }
    }
    throw new ConformanceError(`conformance to ${found.source}: ${what}, shrunk to ${trace.length} events:\n${lines(trace)}\n${why ?? await differ(trace)}`, trace, seed, what);
  };

  return { differ, run, fail, seen, outcomes, acceptedTransitions, refusedTransitions, filed, filesOf, keys, walks, steps, seed };
}

export type ComparisonShape = "scalar" | { set: ComparisonShape } | { list: ComparisonShape } | { map: ComparisonShape } | { fields: Record<string, ComparisonShape> } | { variants: Record<string, ComparisonShape> };

function serializeCanonical(raw: unknown, shape: ComparisonShape, seen: Set<object> = new Set()): string | undefined {
  let value: any = raw;
  if (value !== null && typeof value === "object" && typeof value.toJSON === "function") {
    value = value.toJSON();
  }
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value) ? String(value) : "null";
  if (t === "boolean") return value ? "true" : "false";
  if (t === "undefined" || t === "function" || t === "symbol") return undefined;
  if (t === "bigint") return JSON.stringify(value.toString());
  if (seen.has(value as object)) throw new TypeError("Cannot canonically serialize a circular structure");
  seen.add(value as object);
  try {
    if (value instanceof Map) {
      const mapShape = shape !== "scalar" && "map" in shape ? shape.map : "scalar";
      const entries: string[] = [];
      for (const [k, v] of value.entries()) {
        const ks = typeof k === "string" ? JSON.stringify(confText(k)) : serializeCanonical(k, "scalar", seen) ?? "null";
        const vs = serializeCanonical(v, mapShape, seen) ?? "null";
        entries.push(`[${ks},${vs}]`);
      }
      if (entries.length > 1) entries.sort(compareText);
      return `Map:[${entries.join(",")}]`;
    }
    if (value instanceof Set) {
      const setElement = shape !== "scalar" && "set" in shape ? shape.set : "scalar";
      const items: string[] = [];
      for (const entry of value.values()) {
        items.push(serializeCanonical(entry, setElement, seen) ?? "null");
      }
      if (items.length > 1) items.sort(compareText);
      return `Set:[${items.join(",")}]`;
    }
    const current: ComparisonShape = shape !== "scalar" && "variants" in shape
      ? (typeof value.tag === "string" && Object.hasOwn(shape.variants, confText(value.tag)) ? shape.variants[confText(value.tag)] ?? "scalar" : "scalar")
      : shape;
    if (Array.isArray(value)) {
      const setElement = current !== "scalar" && "set" in current ? current.set : undefined;
      const element: ComparisonShape = setElement ?? (current !== "scalar" && "list" in current ? current.list : "scalar");
      const len = value.length;
      if (len === 0) return "[]";
      const items = new Array<string>(len);
      for (let i = 0; i < len; i++) {
        items[i] = serializeCanonical(value[i], element, seen) ?? "null";
      }
      if (setElement !== undefined && len > 1) items.sort(compareText);
      return `[${items.join(",")}]`;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    if (keys.length > 1) keys.sort();
    const fields = current !== "scalar" && "fields" in current ? current.fields : undefined;
    const mapShape = fields === undefined && current !== "scalar" && "map" in current ? current.map : undefined;
    let out = "{";
    let first = true;
    const emitted = new Set<string>();
    for (const key of keys) {
      const clean = confText(key);
      if (emitted.has(clean)) continue;
      const childShape = fields ? (Object.hasOwn(fields, clean) ? fields[clean] ?? "scalar" : "scalar") : (mapShape ?? "scalar");
      const serialized = ["tag", "type", "kind"].includes(clean) && typeof value[key] === "string" ? JSON.stringify(confText(value[key])) : serializeCanonical(value[key], childShape, seen);
      if (serialized === undefined) continue;
      emitted.add(clean);
      if (!first) out += ",";
      else first = false;
      out += `${JSON.stringify(clean)}:${serialized}`;
    }
    return `${out}}`;
  } finally {
    seen.delete(value as object);
  }
}

export function canonical(value: unknown, shape: ComparisonShape): string {
  const result = serializeCanonical(value, shape);
  if (result === undefined) throw new Error("an observation must be a JSON value");
  return result;
}

const show = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(x);

/** A small seeded generator, so that a walk repeats exactly. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

/** A recorded line either starts from a state or applies an event; state observations may be sparse. */
export interface Line { event?: unknown; by?: unknown; state?: unknown; out?: unknown; receipts?: unknown }

/** Validate an input once for both driver and recorded-trace conformance. */
export function transition<S, E>(oracle: Oracle<S, E>, found: Found<E>, before: S, raw: unknown, by: unknown): { event: E; allowed: boolean; after: S; out?: unknown } | string {
  const event = oracle.parseEvent(raw);
  if (event === undefined) return `${show(raw)} is not an event of the spec`;
  if (found.sender ? by === undefined || !oracle.parseSender || oracle.parseSender(by) === undefined : by !== undefined)
    return found.sender ? "the event needs a valid sender" : "the spec's events have no sender";
  const result = oracle.step(before, event, by);
  const { state: after, out } = found.outputShape ? result as { state: S; out: unknown } : { state: result as S, out: undefined };
  return { event, allowed: oracle.enabled(before, event, by), after, out };
}

/**
 * What is wrong with the receipts the application filed for `event`, which the spec `allowed` or refused: each is a
 * debt, or of this machine and for `event` where the spec accepted it; and, where `files` names the effects an
 * accepted event of its transition files, exactly those, once each.
 */
export function receiptProblem<S, E>(oracle: Oracle<S, E>, found: Found<E>, event: E, allowed: boolean, receipts: unknown, files?: readonly string[]): string | undefined {
  if (!Array.isArray(receipts)) return `the application's receipts are ${show(receipts)}, not a list`;
  for (const r of receipts as Filed[]) {
    const debt = r?.step === null;
    if (!r || typeof r !== "object" || typeof r.spec !== "string" || typeof r.effect !== "string" || !(debt ? r.event === null : typeof r.step === "string"))
      return `${show(r)} is not a receipt that fileReceipt or fileDebt made`;
    if (confText(r.spec) !== confText(found.spec)) return `the application filed a receipt of ${r.effect} for ${r.spec}, not for ${found.spec}`;
    if (debt) continue;
    if (!allowed) return `the application filed a receipt of ${r.effect} for an event the spec refuses`;
    const parsed = oracle.parseEvent(r.event);
    if (confText(r.step) !== eventTypeOf(event) || parsed === undefined || canonical(parsed, "scalar") !== canonical(event, "scalar"))
      return `the application filed a receipt of ${r.effect} for ${show(r.event)}, not for the event the spec accepted`;
  }
  const got = (receipts as Filed[]).filter((r) => r.step !== null).map((r) => confText(r.effect)).sort(compareText);
  if (allowed && files && show(got) !== show(files.map((file) => confText(file)).sort(compareText)))
    return `the application filed receipts of ${show(got)}, where each ${eventTypeOf(event)} the spec accepts files ${show([...files].sort(compareText))}`;
}

function compareObservationWithCanonical<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, expected: S, raw: unknown, view?: (state: S) => V, knownWant?: string): { problem?: string; have?: string } {
  const actual = view ? raw : oracle.parseState(raw);
  if (actual === undefined) return { problem: `reads back as ${show(raw)}, which is not a state the spec allows` };
  const shape = view ? "scalar" : found.shape;
  const want = knownWant ?? canonical(view ? view(expected) : expected, shape);
  const have = canonical(actual, shape);
  return want === have ? { have } : { problem: `should be ${want}, but the application has ${have}`, have };
}

/** Compare what the real application exposed, keeping sets independent of their iteration order. */
export function compareObservation<S, E, V>(oracle: Oracle<S, E>, found: Found<E>, expected: S, raw: unknown, view?: (state: S) => V): string | undefined {
  return compareObservationWithCanonical(oracle, found, expected, raw, view).problem;
}

/** The first disagreement in a recorded trace. At least one real state must have been observed. */
export function departure<S, E>(oracle: Oracle<S, E>, found: Found<E>, lines: unknown[]): { line: number; why: string } | undefined {
  let current = oracle.initial;
  let observed = 0;
  for (const [i, raw] of lines.entries()) {
    const fail = (why: string) => ({ line: i + 1, why });
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !["event", "by", "state", "out", "receipts"].includes(confText(key))))
      return fail(`${show(raw)} is not {event?, by?, state?, out?, receipts?}`);
    const line = confValue(raw) as Line;
    if (line.event === undefined) {
      if (line.by !== undefined || Object.hasOwn(line, "out") || Object.hasOwn(line, "receipts")) return fail("a start line has no sender, emitted effects or receipts");
      if (Object.hasOwn(line, "state")) {
        const state = oracle.parseState(line.state);
        if (state === undefined) return fail(`the program starts from an invalid state ${show(line.state)}`);
        current = state;
        observed++;
      } else current = oracle.initial;
      continue;
    }
    const applied = transition(oracle, found, current, line.event, line.by);
    if (typeof applied === "string") return fail(applied);
    current = applied.after;
    if (Object.hasOwn(line, "out")) {
      if (!found.outputShape) return fail("this spec does not emit effects");
      if (canonical(line.out, found.outputShape) !== canonical(applied.out, found.outputShape)) return fail("emitted effects differ from the spec");
    }
    const filed = Object.hasOwn(line, "receipts") && receiptProblem(oracle, found, applied.event, applied.allowed, line.receipts);
    if (filed) return fail(filed);
    if (Object.hasOwn(line, "state")) {
      observed++;
      const problem = compareObservation(oracle, found, current, line.state);
      if (problem) return fail(problem);
    }
  }
  if (!observed) return { line: Math.max(1, lines.length), why: "the trace contains no observed state" };
}
