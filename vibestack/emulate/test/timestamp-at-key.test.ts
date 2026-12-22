import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape unix timestamp keys", () => {
  it("does not treat a seconds value under status/category/format as volatile", () => {
    for (const key of ["status", "category", "format", "chat"]) {
      expect(extractShape({ [key]: 1_700_000_000 })).toEqual({
        kind: "object",
        fields: { [key]: { kind: "number" } },
      });
    }
    for (const key of ["created_at", "updatedAt"]) {
      expect(extractShape({ [key]: 1_700_000_000 })).toEqual({
        kind: "object",
        fields: { [key]: { kind: "number", volatile: "unix-timestamp" } },
      });
    }
  });
});
