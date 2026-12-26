import { describe, expect, it } from "vitest";
import { canonical } from "../../conformance.ts";

describe("canonical", () => {
  it("tells a bigint from the string and number with the same digits", () => {
    expect(canonical(1n, "scalar")).not.toBe(canonical("1", "scalar"));
    expect(canonical(1n, "scalar")).not.toBe(canonical(1, "scalar"));
    expect(canonical({ count: 1n }, "scalar")).not.toBe(canonical({ count: "1" }, "scalar"));
    expect(canonical(-2n, "scalar")).toBe(canonical(-2n, "scalar"));
  });
});
