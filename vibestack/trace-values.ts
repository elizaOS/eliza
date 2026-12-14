import { digest } from "./util.ts";

const BIGINT_TAG = "$vsBigInt";
const MAP_TAG = "$vsMap";
const SET_TAG = "$vsSet";
const OBJ_TAG = "$vsObj";
const NUM_TAG = "$vsNum";
const UNDEF_TAG = "$vsUndef";

export function encodeCachedValue(value: unknown): unknown {
  if (value === undefined) return { [UNDEF_TAG]: true };
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
    return { [NUM_TAG]: Object.is(value, -0) ? "-0" : String(value) };
  }
  if (typeof value === "bigint") return { [BIGINT_TAG]: value.toString() };
  if (Array.isArray(value)) return value.map(encodeCachedValue);
  if (value instanceof Map) {
    return { [MAP_TAG]: [...value.entries()].map(([k, v]) => [encodeCachedValue(k), encodeCachedValue(v)]) };
  }
  if (value instanceof Set) {
    return { [SET_TAG]: [...value.values()].map(encodeCachedValue) };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    const out = Object.fromEntries(entries.map(([k, v]) => [k, encodeCachedValue(v)]));
    if (entries.length === 1 && (entries[0]![0] === BIGINT_TAG || entries[0]![0] === MAP_TAG || entries[0]![0] === SET_TAG || entries[0]![0] === OBJ_TAG || entries[0]![0] === NUM_TAG || entries[0]![0] === UNDEF_TAG)) {
      return { [OBJ_TAG]: out };
    }
    return out;
  }
  return value;
}

export function decodeCachedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeCachedValue);
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1) {
      const only = keys[0]!;
      if (only === UNDEF_TAG && rec[only] === true) return undefined;
      if (only === NUM_TAG && (rec[only] === "NaN" || rec[only] === "Infinity" || rec[only] === "-Infinity" || rec[only] === "-0")) {
        return rec[only] === "-0" ? -0 : Number(rec[only]);
      }
      if (only === BIGINT_TAG && typeof rec[only] === "string") return BigInt(rec[only]);
      if (only === MAP_TAG && Array.isArray(rec[only])) {
        return new Map((rec[only] as [unknown, unknown][]).map(([k, v]) => [decodeCachedValue(k), decodeCachedValue(v)]));
      }
      if (only === SET_TAG && Array.isArray(rec[only])) {
        return new Set((rec[only] as unknown[]).map(decodeCachedValue));
      }
      if (only === OBJ_TAG && rec[only] !== null && typeof rec[only] === "object") {
        return Object.fromEntries(Object.entries(rec[only]).map(([k, v]) => [k, decodeCachedValue(v)]));
      }
    }
    return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, decodeCachedValue(v)]));
  }
  return value;
}

export const traceDigest = (value: unknown) => digest(JSON.stringify(encodeCachedValue(value)));
