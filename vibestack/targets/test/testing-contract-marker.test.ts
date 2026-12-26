import { describe, expect, it } from "vitest";
import { contract, isContract } from "../../testing/properties.ts";

describe("contract marker", () => {
  it("reads the marker at its word, on the object itself", () => {
    const declared = contract({ input: undefined as never, run: (value: number) => value });
    expect(isContract(declared)).toBe(true);
    expect(isContract({ "~vibestack/testing/Contract": false })).toBe(false);
    expect(isContract(Object.create(declared))).toBe(false);
    expect(isContract({})).toBe(false);
    expect(isContract(null)).toBe(false);
  });
});
