import { describe, expect, it } from "vitest";
import { promptFor } from "../../studio/src/doc.ts";

const manifest = { published: "now", changes: [], regenerate: [], code: [] } as never;

describe("the sync prompt limit", () => {
  it("keeps the prompt within a limit that is not a whole count", () => {
    expect(promptFor(manifest, { check: "check" }, Number.NaN)).toBe("");
    expect(promptFor(manifest, { check: "check" }, 10.9).length).toBeLessThanOrEqual(10);
    expect(promptFor(manifest, { check: "check" }, -5)).toBe("");
    expect(promptFor(manifest, { check: "check" })).toContain("Sync the specs");
    const emoji = promptFor(manifest, { check: "\u{1f600}" });
    const at = emoji.indexOf("\u{1f600}");
    expect(promptFor(manifest, { check: "\u{1f600}" }, at + 1)).not.toMatch(/[\ud800-\udbff]$/);
    const combining = promptFor(manifest, { check: "cafe\u0301" });
    const eAt = combining.indexOf("cafe\u0301");
    expect(promptFor(manifest, { check: "cafe\u0301" }, eAt + 4).endsWith("caf")).toBe(true);
    expect(promptFor(undefined, { check: "check" }, 10.9).length).toBeLessThanOrEqual(10);
    expect(promptFor(undefined, { check: "check" }, Number.NaN)).toBe("");
    expect(promptFor(undefined, { check: "check" }, -5)).toBe("");
  });
});
