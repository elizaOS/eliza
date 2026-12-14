import { describe, expect, it } from "vitest";
import { plain } from "../../gen/kinds.ts";

describe("plain", () => {
  it("refuses a map whose keys read as one", () => {
    expect(() => plain({ "#map": [[1, "number"], ["1", "string"]] }, () => false)).toThrow(/both read as/);
    expect(plain({ "#map": [[1, "a"], [2, "b"]] }, () => false)).toEqual({ "1": "a", "2": "b" });
  });
});
