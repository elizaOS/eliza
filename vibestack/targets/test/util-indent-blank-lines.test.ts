import { describe, expect, it } from "vitest";
import { indent } from "../../util.ts";
describe("indent", () => {
  it("leaves a blank line blank instead of padding it with trailing spaces", () => {
    expect(indent("one\n\ntwo", 4)).toBe("    one\n\n    two");
    expect(indent("one\ntwo")).toBe("      one\n      two");
    expect(indent("", 4)).toBe("");
  });
});
