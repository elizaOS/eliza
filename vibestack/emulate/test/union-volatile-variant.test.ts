import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape union variants", () => {
  it("keeps a plain-string variant next to a volatile-uuid variant", () => {
    const shape = extractShape([
      { ref: "123e4567-e89b-42d3-a456-426614174000" },
      true,
      { ref: "plain" },
    ]);
    if (shape.kind !== "array" || shape.item.kind !== "union") {
      throw new Error("expected an array of union variants");
    }
    expect(shape.item.variants).toContainEqual({
      kind: "object",
      fields: { ref: { kind: "string", volatile: "uuid" } },
    });
    expect(shape.item.variants).toContainEqual({
      kind: "object",
      fields: { ref: { kind: "string" } },
    });
  });
});
