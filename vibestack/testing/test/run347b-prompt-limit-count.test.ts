import { describe, expect, it } from "vitest";
import { promptFor } from "../../studio/src/doc.ts";

const manifest = { published: "now", changes: [], regenerate: [], code: [] } as never;

describe("the sync prompt limit", () => {
  it("keeps the prompt within a limit that is not a whole count", () => {
    expect(promptFor(manifest, { check: "check" }, Number.NaN)).toBe("");
    expect(promptFor(manifest, { check: "check" }, 10.9).length).toBeLessThanOrEqual(10);
    expect(promptFor(manifest, { check: "check" }, -5)).toBe("");
  });
});
