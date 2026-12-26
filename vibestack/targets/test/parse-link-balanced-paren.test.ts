import { describe, expect, it } from "vitest";
import { parseSpec } from "../../parse.ts";

const referencesOf = (prose: string) =>
  parseSpec("/tmp", "spec/a.md", `## Story\n\n${prose}\n`).references.map((r) => r.target);

describe("spec prose links", () => {
  it("reads a link target holding a balanced pair of parentheses whole", () => {
    expect(referencesOf("See [the guide](guide_(v2).md).")).toEqual(["guide_(v2).md"]);
  });
  it("still reads plain, titled and angle-bracket targets, and skips images", () => {
    expect(referencesOf("[a](plain.md) [b](titled.md \"Title\") [c](<angle (v2).md>) ![d](image_(1).md)"))
      .toEqual(["plain.md", "titled.md", "angle (v2).md"]);
  });
});
