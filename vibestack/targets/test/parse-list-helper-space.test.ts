import { describe, expect, it } from "vitest";
import { expandListHelpers } from "../../parse.ts";

describe("expandListHelpers", () => {
  it("expands a helper written with a space before its parenthesis", () => {
    expect(expandListHelpers("pure val ok = xs.every (x => x > 0)")).toContain(".foldl(true,");
    expect(expandListHelpers("pure val ok = xs.includes (3)")).toContain(".foldl(false,");
  });
  it("keeps line numbers when the parenthesis is on the next line", () => {
    const out = expandListHelpers("pure val ok = xs.some\n  (x => x > 0)\npure val next = 1");
    expect(out).toContain(".foldl(false,");
    expect(out.split("\n")).toHaveLength(3);
    expect(out.split("\n")[2]).toBe("pure val next = 1");
  });
  it("still expands the unspaced spelling and leaves strings alone", () => {
    expect(expandListHelpers("pure val ok = xs.every(x => x > 0)")).toContain(".foldl(true,");
    expect(expandListHelpers('pure val s = "xs.every (x)"')).toBe('pure val s = "xs.every (x)"');
  });
});
