import { describe, expect, it } from "vitest";
import { parseQuintValue } from "../src/graph.ts";

describe("parseQuintValue", () => {
  it("reads a quint string with its escapes", () => {
    expect(parseQuintValue('"a\\nb"')).toBe("a\nb");
    expect(parseQuintValue('"a\\"b"')).toBe('a"b');
    expect(parseQuintValue('"plain"')).toBe("plain");
  });
});
