import { describe, expect, it } from "vitest";
import { specOrder } from "../../studio/src/markdown.ts";

describe("spec order", () => {
  it("lists a directory index before its hyphenated sibling", () => {
    const files = ["spec/foo-bar.md", "spec/foo/a.md", "spec/foo/index.md", "spec/index.md"];
    expect([...files].sort((a, b) => specOrder(a, b))).toEqual(["spec/index.md", "spec/foo/index.md", "spec/foo/a.md", "spec/foo-bar.md"]);
  });
});
