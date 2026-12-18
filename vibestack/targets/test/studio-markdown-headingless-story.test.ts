import { describe, expect, it } from "vitest";
import { outlineOf, textOf } from "../../studio/src/markdown.ts";

describe("spec outline text", () => {
  it("writes a headingless story back without inventing a heading", () => {
    const text = "### First rule\n\nBody.\n\n## Later\n\nMore.\n";
    expect(textOf(outlineOf("spec/index.md", text))).toBe(text);
  });
});
