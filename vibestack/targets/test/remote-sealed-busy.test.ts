import { describe, expect, it } from "vitest";
import { isSealed } from "../../remote/adopt.ts";

describe("isSealed busy count", () => {
  it("admits no busy count that is not a whole number of jobs", () => {
    const facts = { setup: "", provision: "", node: "22.0.0", specResults: 3, depot: "/depot" };
    expect(isSealed({ facts, busy: 0 })).toBe(true);
    expect(isSealed({ facts: null, busy: 2 })).toBe(true);
    expect(isSealed({ facts: null, busy: 1.5 })).toBe(false);
    expect(isSealed({ facts: null, busy: -1 })).toBe(false);
    expect(isSealed({ facts: null, busy: Number.NaN })).toBe(false);
  });
});
