import { describe, expect, it } from "vitest";
import { boundedConcurrencyLimit } from "../../mutate.ts";

describe("bounded concurrency limit", () => {
  it("falls back on a non-finite limit", () => {
    expect(boundedConcurrencyLimit(2, 10)).toBe(2);
    expect(boundedConcurrencyLimit(2.9, 10)).toBe(2);
    expect(boundedConcurrencyLimit(0, 10)).toBe(1);
    expect(boundedConcurrencyLimit(99, 10)).toBe(10);
    expect(boundedConcurrencyLimit(Number.NaN, 10)).toBe(4);
    expect(boundedConcurrencyLimit(Number.POSITIVE_INFINITY, 10)).toBe(4);
    expect(boundedConcurrencyLimit(Number.NaN, 2)).toBe(2);
  });
});
