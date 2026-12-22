import { describe, expect, it } from "vitest";
import { canonical } from "../../conformance.ts";

describe("canonical", () => {
  it("tells negative zero from zero", () => {
    expect(canonical(-0, "scalar")).not.toBe(canonical(0, "scalar"));
    expect(canonical([-0], "scalar")).not.toBe(canonical([0], "scalar"));
    expect(canonical({ n: -0 }, "scalar")).not.toBe(canonical({ n: 0 }, "scalar"));
    expect(canonical(-0, "scalar")).not.toBe(canonical("-0", "scalar"));
  });
});
