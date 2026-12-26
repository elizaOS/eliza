import { describe, expect, it } from "vitest";
import { slugifyStory } from "../stories.ts";

describe("slugifyStory accents", () => {
  it("keeps the letters of an accented title", () => {
    expect(slugifyStory("spec/café.md", "Story: Café Über")).toBe("cafe--cafe-uber");
  });
});
