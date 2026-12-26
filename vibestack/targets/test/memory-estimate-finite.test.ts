import { describe, expect, it } from "vitest";
import { estimateFor, learnedAfter, PRIOR_BYTES } from "../../memory.ts";

describe("memory estimate finite guards", () => {
  it("falls back to the prior on a non-finite or non-positive learned peak", () => {
    expect(estimateFor(undefined, 8e9)).toBe(PRIOR_BYTES);
    expect(estimateFor(1e9, 8e9)).toBe(1.2e9);
    expect(estimateFor(Number.NaN, 8e9)).toBe(PRIOR_BYTES);
    expect(estimateFor(Number.POSITIVE_INFINITY, 8e9)).toBe(PRIOR_BYTES);
    expect(estimateFor(-5, 8e9)).toBe(PRIOR_BYTES);
    expect(estimateFor(1e9, 1e9)).toBe(1e9);
  });

  it("keeps a finite learned peak when a run peak is non-finite", () => {
    expect(learnedAfter(1e9, 5e8)).toBe(850_000_000);
    expect(learnedAfter(1e9, Number.NaN)).toBe(850_000_000);
    expect(learnedAfter(Number.NaN, 5e8)).toBe(500_000_000);
    expect(learnedAfter(undefined, Number.POSITIVE_INFINITY)).toBe(0);
  });
});
