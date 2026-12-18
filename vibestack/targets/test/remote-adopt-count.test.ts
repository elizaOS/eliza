import { describe, expect, it } from "vitest";
import { isBoxFacts, isSealed } from "../../remote/adopt.ts";

describe("box facts", () => {
  it("trusts no box count that is not a count", () => {
    const facts = { setup: "", provision: "", node: "22.0.0", specResults: 3, depot: "/depot" };
    expect(isBoxFacts(facts)).toBe(true);
    expect(isBoxFacts({ ...facts, specResults: -1 })).toBe(false);
    expect(isBoxFacts({ ...facts, specResults: 1.5 })).toBe(false);
    expect(isSealed({ facts, busy: 0 })).toBe(true);
    expect(isSealed({ facts: null, busy: 2 })).toBe(true);
    expect(isSealed({ facts: null, busy: -1 })).toBe(false);
    expect(isSealed({ facts: null, busy: 0.5 })).toBe(false);
  });
});
