import { describe, expect, it } from "vitest";
import { indent } from "../../util.ts";

describe("indent finite guard", () => {
  it("indents by a whole number of spaces as before", () => {
    expect(indent("x")).toBe("      x");
    expect(indent("x\ny", 2)).toBe("  x\n  y");
    expect(indent("x", 0)).toBe("x");
    expect(indent("x", 2.9)).toBe("  x");
  });
  it("falls back to the default on a non-finite width and never throws on a negative one", () => {
    expect(indent("x", Number.NaN)).toBe("      x");
    expect(indent("x", Number.POSITIVE_INFINITY)).toBe("      x");
    expect(indent("x", -1)).toBe("x");
  });
});
