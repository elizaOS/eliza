import { describe, expect, it } from "vitest";
import { profile, type TestProfile } from "./profile.ts";

const mode: TestProfile = (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE === "nightly" ? "nightly" : "normal";

export type PlainResult<A, E = unknown> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E };

export interface StandardSchemaLike<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => { readonly value: Output } | { readonly issues: ReadonlyArray<{ readonly message: string }> };
  };
}

export interface PlainStoreModule {
  readonly initial: unknown;
  readonly step: (state: any, event: any, by?: any) => any;
  readonly enabled: (state: any, event: any, by?: any) => boolean;
  readonly inv?: (state: any) => boolean;
  readonly parseEvent: (input: unknown) => any;
  readonly parseState: (input: unknown) => any;
  readonly parseSender?: (input: unknown) => any;
  readonly decodeEvent: (input: unknown) => PlainResult<any>;
  readonly decodeState: (input: unknown) => PlainResult<any>;
  readonly decodeSender?: (input: unknown) => PlainResult<any>;
  readonly StandardSchemas?: {
    readonly Event?: StandardSchemaLike;
    readonly State?: StandardSchemaLike;
    readonly Sender?: StandardSchemaLike;
  };
  readonly admits?: Record<string, readonly unknown[]>;
}

export interface StorePropertyOptions {
  readonly runs?: number;
  readonly seed?: number;
  readonly sampleEvents?: readonly unknown[];
  readonly sampleSenders?: readonly unknown[];
  readonly maxTraceLength?: number;
}

class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed | 0) || 1;
  }

  nextUint32(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0);
  }

  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + (this.nextUint32() % (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

function wireValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Set) return [...value].map(wireValue);
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) out[String(k)] = wireValue(v);
    return out;
  }
  if (Array.isArray(value)) return value.map(wireValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = wireValue(v);
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
    const arrA = [...a];
    const arrB = [...b];
    return arrA.every((item) => arrB.some((other) => deepEqual(item, other)));
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (!b.has(k) || !deepEqual(v, b.get(k))) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function isStandardValid(schema: StandardSchemaLike, input: unknown): { ok: true; value: unknown } | { ok: false } {
  const res = schema["~standard"].validate(input);
  if ("issues" in res) return { ok: false };
  return { ok: true, value: res.value };
}

function generateMalformedPayloads(rng: SeededRng, template: unknown, count: number): unknown[] {
  const base: unknown[] = [
    undefined,
    null,
    true,
    false,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "__vibestack_invalid__",
    "",
    -9999999999999,
    [],
    {},
    { type: "__vibestack_unknown_event__" },
    { __proto__: { polluted: true } },
  ];

  const out: unknown[] = [...base];
  const wrongValues: unknown[] = [null, undefined, true, "bad", -1, 3.14159, {}, [null, "bad"]];
  const wired = wireValue(template);

  for (let i = 0; i < count; i += 1) {
    if (wired && typeof wired === "object" && !Array.isArray(wired)) {
      const obj = wired as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length > 0) {
        const modePick = rng.int(0, 3);
        const copy: Record<string, unknown> = { ...obj };
        if (modePick === 0) {
          delete copy[rng.pick(keys)];
          out.push(copy);
        } else if (modePick === 1) {
          const targetKey = rng.pick(keys);
          const original = copy[targetKey];
          const replacement = rng.pick(wrongValues.filter((v) => typeof v !== typeof original));
          copy[targetKey] = replacement;
          out.push(copy);
        } else if (modePick === 2 && "type" in copy) {
          copy.type = `__invalid_${rng.int(1, 9999)}`;
          out.push(copy);
        } else {
          out.push({ [`__unexpected_${rng.int(1, 999)}`]: rng.pick(wrongValues) });
        }
        continue;
      }
    }
    out.push({ [`__malformed_${i}`]: rng.pick(wrongValues) });
  }
  return out;
}

function distinctKey(value: unknown, ancestors: Set<object> = new Set()): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return `bigint:${value.toString()}`;
  if (typeof value === "number") return `number:${Object.is(value, -0) ? "-0" : String(value)}`;
  if (typeof value !== "object") return `${typeof value}:${JSON.stringify(String(value))}`;
  const obj = value as object;
  if (ancestors.has(obj)) return "circular";
  ancestors.add(obj);
  try {
    if (Array.isArray(value)) return `array:[${value.map((item) => distinctKey(item, ancestors)).join(",")}]`;
    if (value instanceof Set) return `set:{${[...value].map((item) => distinctKey(item, ancestors)).sort().join(",")}}`;
    if (value instanceof Map) {
      const entries = [...value.entries()].map(([k, v]) => `${distinctKey(k, ancestors)}=>${distinctKey(v, ancestors)}`).sort();
      return `map:{${entries.join(",")}}`;
    }
    if (value instanceof Date) return `date:${String(value.getTime())}`;
    const entries = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${distinctKey((value as Record<string, unknown>)[k], ancestors)}`);
    return `object:{${entries.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

export function collectParsedUnique(candidates: readonly unknown[], parse: (input: unknown) => unknown): unknown[] {
  const found: unknown[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const parsed = parse(candidate);
    if (parsed === undefined) continue;
    const key = distinctKey(parsed);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(parsed);
  }
  return found;
}

function discoverCandidateEvents(store: PlainStoreModule, sampleEvents?: readonly unknown[]): unknown[] {
  const candidates: unknown[] = [...(sampleEvents ?? [])];
  if (store.admits) {
    for (const eventType of Object.keys(store.admits)) {
      candidates.push({ type: eventType });
      for (const n of [0, 1, 2, 5]) {
        candidates.push({ type: eventType, amount: n }, { type: eventType, value: n }, { type: eventType, delta: n });
      }
    }
  }
  return collectParsedUnique(candidates, (c) => store.parseEvent(c));
}

function discoverCandidateSenders(store: PlainStoreModule, sampleSenders?: readonly unknown[]): unknown[] {
  if (!store.parseSender) return [];
  const candidates: unknown[] = [...(sampleSenders ?? [])];
  if (store.admits) {
    for (const roles of Object.values(store.admits)) {
      for (const role of roles) candidates.push(role, { tag: role }, { type: role });
    }
  }
  return collectParsedUnique(candidates, (c) => store.parseSender!(c));
}

function unwrapNextState(store: PlainStoreModule, stepped: unknown): unknown {
  if (stepped && typeof stepped === "object" && "state" in stepped && "out" in stepped) {
    const candidate = (stepped as { state: unknown }).state;
    if (store.parseState(wireValue(candidate)) !== undefined) return candidate;
  }
  return stepped;
}

/**
 * Zero-Effect property-based test suite for generated plain TypeScript stores (`gen/*.store.ts`).
 * Verifies `parseState`/`decodeState`, `parseEvent`/`decodeEvent`, `parseSender`/`decodeSender`,
 * `StandardSchemas` roundtrips, invalid-input rejection, and `inv(step(s, e))` preservation.
 */
export function describeStoreProperties(
  name: string,
  store: PlainStoreModule,
  options: StorePropertyOptions = {},
): void {
  const fuzz = profile(mode);
  const runs = options.runs ?? Math.min(fuzz.runs, 200);
  const seed = options.seed ?? fuzz.seed;
  const maxTraceLength = options.maxTraceLength ?? 25;

  describe(name, () => {
    it("parseState / decodeState / StandardSchemas.State roundtrip initial state stably", () => {
      const wired = wireValue(store.initial);
      const parsed = store.parseState(wired);
      expect(parsed).toBeDefined();
      expect(deepEqual(parsed, store.initial)).toBe(true);
      expect(deepEqual(wireValue(parsed), wired)).toBe(true);

      const decoded = store.decodeState(wired);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(deepEqual(decoded.value, store.initial)).toBe(true);

      if (store.StandardSchemas?.State) {
        const std = isStandardValid(store.StandardSchemas.State, wired);
        expect(std.ok).toBe(true);
        if (std.ok) expect(deepEqual(std.value, store.initial)).toBe(true);
      }
    });

    it("parseState / decodeState / StandardSchemas.State reject malformed inputs", () => {
      const rng = new SeededRng(seed);
      const malformed = generateMalformedPayloads(rng, store.initial, runs);
      let checkedInvalid = 0;
      for (const bad of malformed) {
        if (deepEqual(wireValue(bad), wireValue(store.initial))) continue;
        const parsed = store.parseState(bad);
        const decoded = store.decodeState(bad);
        if (parsed === undefined) {
          checkedInvalid += 1;
          expect(decoded.ok).toBe(false);
          if (store.StandardSchemas?.State) {
            expect(isStandardValid(store.StandardSchemas.State, bad).ok).toBe(false);
          }
        } else {
          expect(decoded.ok).toBe(true);
          if (store.StandardSchemas?.State) {
            expect(isStandardValid(store.StandardSchemas.State, bad).ok).toBe(true);
          }
        }
      }
      expect(checkedInvalid).toBeGreaterThan(0);
    });

    it("parseEvent / decodeEvent / StandardSchemas.Event roundtrip valid events and reject malformed inputs", () => {
      const rng = new SeededRng(seed + 17);
      const events = discoverCandidateEvents(store, options.sampleEvents);
      for (const evt of events) {
        const wired = wireValue(evt);
        const parsed = store.parseEvent(wired);
        expect(parsed).toBeDefined();
        expect(deepEqual(parsed, evt)).toBe(true);

        const decoded = store.decodeEvent(wired);
        expect(decoded.ok).toBe(true);
        if (decoded.ok) expect(deepEqual(decoded.value, evt)).toBe(true);

        if (store.StandardSchemas?.Event) {
          const std = isStandardValid(store.StandardSchemas.Event, wired);
          expect(std.ok).toBe(true);
          if (std.ok) expect(deepEqual(std.value, evt)).toBe(true);
        }
      }

      const malformed = generateMalformedPayloads(rng, events[0] ?? { type: "__sample__" }, runs);
      let rejected = 0;
      for (const bad of malformed) {
        const parsed = store.parseEvent(bad);
        const decoded = store.decodeEvent(bad);
        if (parsed === undefined) {
          rejected += 1;
          expect(decoded.ok).toBe(false);
          if (store.StandardSchemas?.Event) {
            expect(isStandardValid(store.StandardSchemas.Event, bad).ok).toBe(false);
          }
        } else {
          expect(decoded.ok).toBe(true);
        }
      }
      expect(rejected).toBeGreaterThan(0);
    });

    if (store.parseSender && store.decodeSender) {
      it("parseSender / decodeSender / StandardSchemas.Sender roundtrip valid senders and reject malformed inputs", () => {
        const rng = new SeededRng(seed + 31);
        const senders = discoverCandidateSenders(store, options.sampleSenders);
        for (const sender of senders) {
          const wired = wireValue(sender);
          const parsed = store.parseSender!(wired);
          expect(parsed).toBeDefined();
          expect(deepEqual(parsed, sender)).toBe(true);

          const decoded = store.decodeSender!(wired);
          expect(decoded.ok).toBe(true);
          if (decoded.ok) expect(deepEqual(decoded.value, sender)).toBe(true);

          if (store.StandardSchemas?.Sender) {
            const std = isStandardValid(store.StandardSchemas.Sender, wired);
            expect(std.ok).toBe(true);
            if (std.ok) expect(deepEqual(std.value, sender)).toBe(true);
          }
        }

        const malformed = generateMalformedPayloads(rng, senders[0] ?? "__sample__", Math.min(runs, 64));
        let rejected = 0;
        for (const bad of malformed) {
          const parsed = store.parseSender!(bad);
          const decoded = store.decodeSender!(bad);
          if (parsed === undefined) {
            rejected += 1;
            expect(decoded.ok).toBe(false);
            if (store.StandardSchemas?.Sender) {
              expect(isStandardValid(store.StandardSchemas.Sender, bad).ok).toBe(false);
            }
          } else {
            expect(decoded.ok).toBe(true);
          }
        }
        expect(rejected).toBeGreaterThan(0);
      });
    }

    it("inv(step(s, e)) preserves invariants and wire-valid states across reachable transitions", () => {
      if (store.inv) expect(store.inv(store.initial)).toBe(true);
      const events = discoverCandidateEvents(store, options.sampleEvents);
      if (events.length === 0) return;

      const senders = discoverCandidateSenders(store, options.sampleSenders);
      const rng = new SeededRng(seed + 53);
      const walks = Math.max(1, Math.min(runs, 100));

      for (let w = 0; w < walks; w += 1) {
        let state = store.initial;
        for (let stepIdx = 0; stepIdx < maxTraceLength; stepIdx += 1) {
          const evt = rng.pick(events);
          const by = senders.length > 0 ? rng.pick(senders) : undefined;
          const isEnabled = store.parseSender ? store.enabled(state, evt, by) : store.enabled(state, evt);
          if (!isEnabled) continue;

          const stepped = store.parseSender ? store.step(state, evt, by) : store.step(state, evt);
          const next = unwrapNextState(store, stepped);
          if (store.inv) expect(store.inv(next)).toBe(true);

          const wired = wireValue(next);
          const reparsed = store.parseState(wired);
          expect(reparsed).toBeDefined();
          expect(deepEqual(reparsed, next)).toBe(true);
          state = next;
        }
      }
    });
  });
}
