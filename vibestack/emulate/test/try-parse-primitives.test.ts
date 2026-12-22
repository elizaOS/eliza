import { describe, expect, it } from "vitest";
import { tryParseJsonHeuristic } from "../server.ts";

describe("tryParseJsonHeuristic primitives", () => {
  it("parses number and string primitives when primitives is set", () => {
    expect(tryParseJsonHeuristic("42", { primitives: true })).toBe(42);
    expect(tryParseJsonHeuristic("-1.5e3", { primitives: true })).toBe(-1500);
    expect(tryParseJsonHeuristic('"hi"', { primitives: true })).toBe("hi");
    expect(tryParseJsonHeuristic("true", { primitives: true })).toBe(true);
  });

  it("leaves non-JSON and unflagged primitives as raw strings", () => {
    expect(tryParseJsonHeuristic("42")).toBe("42");
    expect(tryParseJsonHeuristic("hello", { primitives: true })).toBe("hello");
    expect(tryParseJsonHeuristic("01", { primitives: true })).toBe("01");
    expect(tryParseJsonHeuristic('"unterminated', { primitives: true })).toBe('"unterminated');
  });
});
