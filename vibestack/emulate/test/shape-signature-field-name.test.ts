import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape union variants", () => {
  it("keeps object variants whose field names spell another shape", () => {
    const shape = extractShape([{ v: "s" }, { v: { "a:{b": "x" } }, { v: { a: { b: "x" } } }]);
    expect(shape).toEqual({
      kind: "array",
      item: {
        kind: "object",
        fields: {
          v: {
            kind: "union",
            variants: [
              { kind: "string" },
              { kind: "object", fields: { "a:{b": { kind: "string" } } },
              { kind: "object", fields: { a: { kind: "object", fields: { b: { kind: "string" } } } } },
            ],
          },
        },
      },
    });
  });
});
