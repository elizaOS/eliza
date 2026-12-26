import { describe, expect, it } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("scanSpec heading separator", () => {
  it("reads space-separated headings as before", () => {
    expect(scanSpec("## Story\n### Rule\nprose").map((line) => line.kind)).toEqual(["story", "rule", "prose"]);
  });
  it("reads a tab-separated heading as the heading it is", () => {
    expect(scanSpec("##\tStory\n###\tRule").map((line) => line.kind)).toEqual(["story", "rule"]);
    expect(scanSpec("##Story\n#### Deep").map((line) => line.kind)).toEqual(["prose", "prose"]);
  });
});
