import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape nil/max UUIDs", () => {
  it("classifies nil and max UUIDs as volatile uuid strings", () => {
    for (const id of [
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ]) {
      expect(extractShape({ id })).toEqual({
        kind: "object",
        fields: { id: { kind: "string", volatile: "uuid" } },
      });
    }
  });
});
