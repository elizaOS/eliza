import { describe, expect, it } from "vitest";
import { mutateBudget } from "../../mutate.ts";

describe("mutate budget finite guards", () => {
  it("keeps finite options and the documented defaults", () => {
    expect(mutateBudget(undefined, undefined)).toEqual({ samples: 2000, steps: 20 });
    expect(mutateBudget(500, 10)).toEqual({ samples: 500, steps: 10 });
    expect(mutateBudget(2.9, 3.9)).toEqual({ samples: 2, steps: 3 });
  });
  it("falls back on non-finite or non-positive options", () => {
    expect(mutateBudget(Number.NaN, Number.NaN)).toEqual({ samples: 2000, steps: 20 });
    expect(mutateBudget(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({ samples: 2000, steps: 20 });
    expect(mutateBudget(0, -1)).toEqual({ samples: 2000, steps: 20 });
  });
});
