import { describe, expect, it } from "vitest";
import { isBoxFacts } from "../../remote/adopt.ts";

describe("isBoxFacts spec result count", () => {
  it("admits no count that is not a whole number of results", () => {
    const facts = { setup: "", provision: "", node: "22.0.0", specResults: 3, depot: "/depot" };
    expect(isBoxFacts(facts)).toBe(true);
    expect(isBoxFacts({ ...facts, specResults: 1.5 })).toBe(false);
    expect(isBoxFacts({ ...facts, specResults: -1 })).toBe(false);
    expect(isBoxFacts({ ...facts, specResults: Number.NaN })).toBe(false);
  });
});
