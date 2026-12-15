import { describe, expect, it } from "vitest";
import { r2RequestBudget } from "../../alchemy.ts";

describe("R2 request budget finite guards", () => {
  it("keeps finite options, floors, and defaults", () => {
    expect(r2RequestBudget(undefined, undefined)).toEqual({ timeoutMs: 30_000, maxRetries: 2 });
    expect(r2RequestBudget(5_000, 0)).toEqual({ timeoutMs: 5_000, maxRetries: 0 });
    expect(r2RequestBudget(50, 2.9)).toEqual({ timeoutMs: 100, maxRetries: 2 });
  });
  it("falls back on non-finite options instead of aborting at once or retrying forever", () => {
    expect(r2RequestBudget(Number.NaN, Number.NaN)).toEqual({ timeoutMs: 30_000, maxRetries: 2 });
    expect(r2RequestBudget(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({ timeoutMs: 30_000, maxRetries: 2 });
  });
});
