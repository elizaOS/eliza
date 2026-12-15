import { describe, expect, it } from "vitest";
import { showPending, showRecorded } from "../../review.ts";

describe("showPending/showRecorded notes", () => {
  it("spaces a bare note instead of gluing it to the status", () => {
    expect(showPending({ where: "specs/a.md:1  k", status: "new", note: "through b (k2)" })).toContain("new through b (k2):");
    expect(showRecorded({ where: "specs/a.md:1  k", status: "new", note: "through b (k2)" })).toContain("recorded: new through b (k2)");
  });
  it("keeps the existing separators and drops a blank note", () => {
    expect(showPending({ where: "w", status: "new", note: " through b" })).toContain("new through b:");
    expect(showPending({ where: "w", status: "new", note: ", and declassifies a secret" })).toContain("new, and declassifies");
    expect(showPending({ where: "w", status: "new", note: "   " })).toContain("new:");
    expect(showRecorded({ where: "w", status: "new" })).toContain("recorded: new");
  });
});
