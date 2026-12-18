import { describe, expect, it } from "vitest";
import { profile, type TestProfile } from "./profile.ts";

// eslint-disable-next-line no-control-regex
export function propertyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function propertyValue(value: unknown): unknown {
  if (typeof value === "string") return propertyText(value)
  if (Array.isArray(value)) return value.map((item) => propertyValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[propertyText(key)] = propertyValue(item)
    return plain
  }
  return value
}

export function propertyName(value: unknown): string {
  return typeof value === "string" ? propertyText(value) : ""
}

export function propertyMode(value: unknown): TestProfile {
  return propertyName(value) === "nightly" ? "nightly" : "normal";
}

const mode: TestProfile = propertyMode((import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE);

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

export function wireValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return propertyText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Set) return [...value].map(wireValue);
  if (value instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of value.entries()) out[propertyText(String(k))] = wireValue(v);
    return out;
  }
  if (Array.isArray(value)) return value.map(wireValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[propertyText(k)] = wireValue(v);
  return out;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "string" && typeof b === "string") return propertyText(a) === propertyText(b);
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
    const plainB = new Map([...b.entries()].map(([k, v]) => [typeof k === "string" ? propertyText(k) : k, v]));
    for (const [k, v] of a.entries()) {
      const key = typeof k === "string" ? propertyText(k) : k;
      if (!plainB.has(key) || !deepEqual(v, plainB.get(key))) return false;
    }
    return true;
  }
  const plainA = propertyValue(a) as Record<string, unknown>;
  const plainB = propertyValue(b) as Record<string, unknown>;
  const keysA = Object.keys(plainA).sort();
  const keysB = Object.keys(plainB).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && deepEqual(plainA[k], plainB[k]));
}

function isStandardValid(schema: StandardSchemaLike, input: unknown): { ok: true; value: unknown } | { ok: false } {
  const standard = (propertyValue(schema) as StandardSchemaLike)["~standard"];
  const validate = standard?.validate ?? schema["~standard"].validate;
  const res = validate(propertyValue(input));
  const plainRes = propertyValue(res) as { value?: unknown; issues?: unknown };
  if ("issues" in plainRes) return { ok: false };
  return { ok: true, value: plainRes.value };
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
  const wired = wireValue(propertyValue(template));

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
        } else if (modePick === 2 && Object.keys(copy).some((key) => propertyText(key) === "type")) {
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

function collectParsedUnique(candidates: readonly unknown[], parse: (input: unknown) => unknown): unknown[] {
  const found: unknown[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const parsed = parse(propertyValue(candidate));
    if (parsed === undefined) continue;
    const key = JSON.stringify(wireValue(parsed));
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(parsed);
  }
  return found;
}

function discoverCandidateEvents(store: PlainStoreModule, sampleEvents?: readonly unknown[]): unknown[] {
  const candidates: unknown[] = [...(sampleEvents ?? [])].map((event) => propertyValue(event));
  if (store.admits) {
    for (const rawEventType of Object.keys(store.admits)) {
      const eventType = propertyText(rawEventType);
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
  const candidates: unknown[] = [...(sampleSenders ?? [])].map((sender) => propertyValue(sender));
  if (store.admits) {
    for (const roles of Object.values(store.admits)) {
      for (const rawRole of roles) { const role = propertyValue(rawRole); candidates.push(role, { tag: role }, { type: role }); }
    }
  }
  return collectParsedUnique(candidates, (c) => store.parseSender!(c));
}

function unwrapNextState(store: PlainStoreModule, rawStepped: unknown): unknown {
  const stepped = propertyValue(rawStepped);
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
  rawName: string,
  rawStore: PlainStoreModule,
  rawOptions: StorePropertyOptions = {},
): void {
  const name = propertyText(rawName);
  const store = propertyValue(rawStore) as PlainStoreModule;
  const options = propertyValue(rawOptions) as StorePropertyOptions;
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
