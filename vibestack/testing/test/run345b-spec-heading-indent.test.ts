import { describe, expect, it } from "vitest";
import { plainText, scanSpec } from "../../scan.ts";

describe("an indented spec heading", () => {
  it("reads as a heading, and four spaces stays prose", () => {
    expect(scanSpec("  ## Story\n   ### Rule\n    ## Code").map((line) => line.kind)).toEqual(["story", "rule", "prose"]);
    expect(plainText("spec.md", "Every E stays.\n")).toBe("Every E stays.\n");
    expect(() => plainText("spec.md", "a\u0085b")).toThrow(/line breaks other than/);
  });
});
