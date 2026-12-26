import { describe, expect, it } from "vitest";
import { computeBackoff, resolveRetryConfig } from "../src/utils/retry.vibe";

describe("retry backoff zero-initial and default clamping", () => {
  it("keeps computeBackoff at 0 when initialMs or maxMs is 0 even at huge attempts", () => {
    expect(computeBackoff({ initialMs: 0, maxMs: 1000, factor: 2, jitter: 0 }, 1)).toBe(0);
    expect(computeBackoff({ initialMs: 0, maxMs: 1000, factor: 2, jitter: 0 }, 1025)).toBe(0);
    expect(computeBackoff({ initialMs: 0, maxMs: 1000, factor: 10, jitter: 0.5 }, 400)).toBe(0);
    expect(computeBackoff({ initialMs: 500, maxMs: 0, factor: 2, jitter: 0 }, 2000)).toBe(0);
  });

  it("clamps out-of-range and non-finite defaults in resolveRetryConfig", () => {
    const cfg = resolveRetryConfig({
      attempts: Number.NaN,
      minDelayMs: -50,
      maxDelayMs: Number.POSITIVE_INFINITY,
      jitter: 2,
    });
    expect(cfg).toEqual({
      attempts: 1,
      minDelayMs: 0,
      maxDelayMs: 0,
      jitter: 1,
    });
  });
});
