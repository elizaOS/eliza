import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape iso-date classification", () => {
  it("does not mark an impossible calendar date as a volatile iso-date", () => {
    expect(extractShape({ when: "2026-99-99T99:99:99Z" })).toEqual({
      kind: "object",
      fields: { when: { kind: "string" } },
    });
    expect(extractShape({ when: "2026-02-30T00:00:00Z" })).toEqual({
      kind: "object",
      fields: { when: { kind: "string" } },
    });
    expect(extractShape({ when: "2026-02-29T00:00:00Z" })).toEqual({
      kind: "object",
      fields: { when: { kind: "string" } },
    });
  });

  it("still marks real dates, including a leap day, as volatile", () => {
    expect(extractShape({ when: "2024-02-29T23:59:59+07:00" })).toEqual({
      kind: "object",
      fields: { when: { kind: "string", volatile: "iso-date" } },
    });
  });
});
