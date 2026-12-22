import { describe, expect, it } from "vitest";
import { canonical } from "../conformance.ts";

describe("canonical boxed primitives", () => {
  it("reads a boxed primitive as the value it wraps, as JSON does", () => {
    expect(canonical(new Number(1), "scalar")).toBe(canonical(1, "scalar"));
    expect(canonical(new String("a"), "scalar")).toBe(canonical("a", "scalar"));
    expect(canonical(new Boolean(true), "scalar")).toBe(canonical(true, "scalar"));
    expect(canonical({ n: new Number(2) }, "scalar")).toBe(canonical({ n: 2 }, "scalar"));
  });
  it("still tells different wrapped values apart", () => {
    expect(canonical(new Number(1), "scalar")).not.toBe(canonical(new Number(2), "scalar"));
    expect(canonical(new Boolean(false), "scalar")).not.toBe(canonical(true, "scalar"));
  });
});
