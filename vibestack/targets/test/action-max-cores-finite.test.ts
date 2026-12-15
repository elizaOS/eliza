import { describe, expect, it } from "vitest";
import { actionMaxCores } from "../../action.ts";

describe("action maxCores finite guard", () => {
  it("keeps a positive whole cap and defaults to 1", () => {
    expect(actionMaxCores(undefined)).toBe(1);
    expect(actionMaxCores(4)).toBe(4);
    expect(actionMaxCores(2.9)).toBe(2);
  });
  it("falls back to 1 on non-finite or non-positive caps", () => {
    expect(actionMaxCores(Number.NaN)).toBe(1);
    expect(actionMaxCores(Number.POSITIVE_INFINITY)).toBe(1);
    expect(actionMaxCores(0)).toBe(1);
    expect(actionMaxCores(-3)).toBe(1);
  });
});
