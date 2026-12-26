import { describe, expect, it } from "vitest";
import { canonical } from "../../conformance.ts";

describe("canonical", () => {
  it("tells non-finite numbers from null and from each other", () => {
    expect(canonical(Infinity, "scalar")).not.toBe(canonical(null, "scalar"));
    expect(canonical(-Infinity, "scalar")).not.toBe(canonical(Infinity, "scalar"));
    expect(canonical(Number.NaN, "scalar")).not.toBe(canonical(null, "scalar"));
    expect(canonical({ limit: Infinity }, "scalar")).not.toBe(canonical({ limit: null }, "scalar"));
  });
});
