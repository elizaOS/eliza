import { describe, expect, it } from "vitest";
import { decodeCachedValue, encodeCachedValue, traceDigest } from "../../trace-values.ts";

describe("cached value distinctness", () => {
  it("digests NaN, null, undefined, absence and -0 apart", () => {
    const digests = [{ x: NaN }, { x: null }, { x: undefined }, {}, { x: -0 }, { x: 0 }].map(traceDigest);
    expect(new Set(digests).size).toBe(digests.length);
  });
  it("round-trips the tagged values", () => {
    expect(decodeCachedValue(encodeCachedValue({ x: undefined }))).toEqual({ x: undefined });
    expect(Object.is((decodeCachedValue(encodeCachedValue({ x: -0 })) as { x: number }).x, -0)).toBe(true);
    expect(Number.isNaN((decodeCachedValue(encodeCachedValue({ x: NaN })) as { x: number }).x)).toBe(true);
  });
});
