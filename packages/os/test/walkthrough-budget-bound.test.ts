import { describe, expect, it } from "vitest";
import { boundedWalkthroughBudget } from "../browser/src/walkthrough-engine.mjs";

describe("walkthrough budget bound", () => {
  it("a NaN step budget falls back to the default instead of never reaching the cap", () => {
    expect(boundedWalkthroughBudget(Number.NaN, 25)).toBe(25);
    expect(boundedWalkthroughBudget(Number.POSITIVE_INFINITY, 3)).toBe(3);
    expect(boundedWalkthroughBudget(undefined, 2)).toBe(2);
    expect(boundedWalkthroughBudget(10, 25)).toBe(10);
  });
});
