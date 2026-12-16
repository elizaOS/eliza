import { describe, expect, it } from "vitest";
import { showMisses } from "../../commands.ts";

describe("showMisses", () => {
  it("truncates a changed value without splitting a character", () => {
    const before = `${"a".repeat(68)}\u{1f600}${"b".repeat(10)}`;
    const shown = showMisses({ entries: 1, misses: [{ stage: "check", subject: "s", at: "t", was: "w", now: "n", changed: [{ part: "p", before, after: "x" }] }] as never, parts: { p: 1 } });
    expect(shown).toContain(`${"a".repeat(68)}... -> x`);
    expect(shown).not.toContain("\ud83d");
  });
});
