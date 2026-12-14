import { describe, expect, it } from "vitest";
import { jsxBindings, type StoryMarkup } from "../markup.ts";

const read = (text: string): StoryMarkup => {
  const result: StoryMarkup = { bindings: [], errors: [] };
  jsxBindings("story.tsx", text, result);
  return result;
};

describe("jsxBindings", () => {
  it("hides a story marked hidden by an empty value", () => {
    expect(read('<div hidden="" data-story="s" />').bindings).toEqual([]);
    expect(read('<div hidden={false} data-story="s" />').bindings.map((b) => b.id)).toEqual(["s"]);
    expect(read('<div hidden={1} data-story="s" />').bindings).toEqual([]);
    expect(read('<div hidden={0} data-story="s" />').bindings.map((b) => b.id)).toEqual(["s"]);
  });
});
