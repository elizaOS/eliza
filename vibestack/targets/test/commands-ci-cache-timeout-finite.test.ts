import { describe, expect, it } from "vitest";
import { ciCacheTimeoutMs } from "../../commands.ts";

describe("ci cache timeout finite guard", () => {
  it("keeps a finite positive timeout and the default", () => {
    expect(ciCacheTimeoutMs(undefined)).toBe(120_000);
    expect(ciCacheTimeoutMs(5_000)).toBe(5_000);
  });
  it("falls back on non-finite or non-positive timeouts", () => {
    expect(ciCacheTimeoutMs(Number.NaN)).toBe(120_000);
    expect(ciCacheTimeoutMs(Number.POSITIVE_INFINITY)).toBe(120_000);
    expect(ciCacheTimeoutMs(0)).toBe(120_000);
    expect(ciCacheTimeoutMs(-1)).toBe(120_000);
  });
});
