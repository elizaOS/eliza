import { describe, expect, it } from "vitest";
import { compareBudget } from "../../compare.ts";

describe("compare budget finite guards", () => {
  it("keeps finite options and the documented defaults", () => {
    expect(compareBudget(undefined, undefined)).toEqual({ samples: 2000, steps: 20 });
    expect(compareBudget(500, 10)).toEqual({ samples: 500, steps: 10 });
    expect(compareBudget(2.9, 3.9)).toEqual({ samples: 2, steps: 3 });
  });

  it("falls back on non-finite or non-positive options", () => {
    expect(compareBudget(Number.NaN, Number.NaN)).toEqual({ samples: 2000, steps: 20 });
    expect(compareBudget(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({ samples: 2000, steps: 20 });
    expect(compareBudget(0, -1)).toEqual({ samples: 2000, steps: 20 });
  });
});
