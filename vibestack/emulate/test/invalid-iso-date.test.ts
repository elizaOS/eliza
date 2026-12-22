import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape invalid ISO dates", () => {
  it("does not classify impossible calendar/clock values as volatile iso-date", () => {
    for (const at of ["2026-13-45T99:99:99Z", "2026-02-30T10:00:00+99:99", "2025-02-29T10:00:00Z"]) {
      expect(extractShape({ at })).toEqual({
        kind: "object",
        fields: { at: { kind: "string" } },
      });
    }
    expect(extractShape({ at: "2024-02-29T10:00:00Z" })).toEqual({
      kind: "object",
      fields: { at: { kind: "string", volatile: "iso-date" } },
    });
  });
});
