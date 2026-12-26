import { digest } from "./util.ts";

const BIGINT_TAG = "$vsBigInt";
const MAP_TAG = "$vsMap";
const SET_TAG = "$vsSet";
const OBJ_TAG = "$vsObj";
const DATE_TAG = "$vsDate";

export function encodeCachedValue(value: unknown): unknown {
  if (typeof value === "bigint") return { [BIGINT_TAG]: value.toString() };
  if (value instanceof Date) { const at = value.getTime(); return { [DATE_TAG]: Number.isNaN(at) ? null : at }; }
  if (Array.isArray(value)) return value.map(encodeCachedValue);
  if (value instanceof Map) {
    return { [MAP_TAG]: [...value.entries()].map(([k, v]) => [encodeCachedValue(k), encodeCachedValue(v)]) };
  }
  if (value instanceof Set) {
    return { [SET_TAG]: [...value.values()].map(encodeCachedValue) };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    const out = Object.fromEntries(entries.map(([k, v]) => [k, encodeCachedValue(v)]));
    if (entries.length === 1 && (entries[0]![0] === BIGINT_TAG || entries[0]![0] === MAP_TAG || entries[0]![0] === SET_TAG || entries[0]![0] === OBJ_TAG || entries[0]![0] === DATE_TAG)) {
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
      if (only === BIGINT_TAG && typeof rec[only] === "string") return BigInt(rec[only]);
      if (only === MAP_TAG && Array.isArray(rec[only])) {
        return new Map((rec[only] as [unknown, unknown][]).map(([k, v]) => [decodeCachedValue(k), decodeCachedValue(v)]));
      }
      if (only === SET_TAG && Array.isArray(rec[only])) {
        return new Set((rec[only] as unknown[]).map(decodeCachedValue));
      }
      if (only === DATE_TAG && (typeof rec[only] === "number" || rec[only] === null)) {
        return new Date(rec[only] === null ? Number.NaN : rec[only]);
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
