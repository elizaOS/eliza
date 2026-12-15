import { describe, expect, it } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("an indented spec heading", () => {
  it("reads as a heading, and four spaces stays prose", () => {
    expect(scanSpec("  ## Story\n   ### Rule\n    ## Code").map((line) => line.kind)).toEqual(["story", "rule", "prose"]);
  });
});
