import { describe, expect, it } from "vitest";
import { effectiveTimeoutMs } from "../runtime.ts";

describe("effectiveTimeoutMs", () => {
  it("falls back for a non-finite timeout instead of expiring or hanging", () => {
    expect(effectiveTimeoutMs(Number.NaN, 10_000)).toBe(10_000);
    expect(effectiveTimeoutMs(Number.POSITIVE_INFINITY, 3_000)).toBe(3_000);
    expect(effectiveTimeoutMs(undefined, 3_000)).toBe(3_000);
  });

  it("keeps a finite timeout and the existing 200ms floor", () => {
    expect(effectiveTimeoutMs(5_000, 10_000)).toBe(5_000);
    expect(effectiveTimeoutMs(10, 10_000)).toBe(200);
  });
});
