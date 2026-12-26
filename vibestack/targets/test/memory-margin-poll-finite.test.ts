import { describe, expect, it } from "vitest";
import { marginAt, pollDelay } from "../../memory.ts";

describe("memory margin/poll finite guards", () => {
  it("keeps the half-gigabyte floor on a non-finite limit", () => {
    expect(marginAt(20e9)).toBe(1e9);
    expect(marginAt(1e9)).toBe(512 * 1024 ** 2);
    expect(marginAt(Number.NaN)).toBe(512 * 1024 ** 2);
    expect(marginAt(Number.POSITIVE_INFINITY)).toBe(512 * 1024 ** 2);
  });

  it("falls back to the base poll delay on NaN or a negative count", () => {
    expect(pollDelay(0)).toBe(500);
    expect(pollDelay(10)).toBe(1_000);
    expect(pollDelay(200)).toBe(5_000);
    expect(pollDelay(Number.NaN)).toBe(500);
    expect(pollDelay(-20)).toBe(500);
    expect(pollDelay(Number.POSITIVE_INFINITY)).toBe(5_000);
  });
});
