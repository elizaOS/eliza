import { describe, expect, it } from "vitest";
import { citationLookup } from "../../review.ts";

describe("citationLookup", () => {
  it("lists a repeated citation location once, in order", () => {
    const citedAt = citationLookup(".", [
      { spec: "spec/a.md", heading: "Rule", at: "src/a.ts:1" },
      { spec: "spec/a.md", heading: "Rule", at: "src/a.ts:1" },
      { spec: "spec/a.md", heading: "Rule", at: "src/b.ts:2" },
      { spec: "spec/a.md", heading: "Other", at: "src/c.ts:3" },
    ]);
    expect(citedAt("spec/a.md", "Rule")).toEqual(["src/a.ts:1", "src/b.ts:2"]);
    expect(citedAt("spec/a.md", "Other")).toEqual(["src/c.ts:3"]);
    expect(citedAt("spec/a.md", "Missing")).toEqual([]);
  });
});
