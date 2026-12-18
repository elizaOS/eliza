import { describe, expect, it } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("scanSpec headings", () => {
  it("reads a spec heading separated by a tab", () => {
    const kinds = scanSpec("##\tStory\n###\tRule\n## Story\n### Rule\n#### Deep\n##NoSpace").map((line) => line.kind);
    expect(kinds).toEqual(["story", "rule", "story", "rule", "prose", "prose"]);
  });
});
