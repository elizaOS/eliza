import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape union variant signatures", () => {
  it("keeps object variants whose field names contain signature separators", () => {
    const shape = extractShape(["x", { a: "s", b: 1 }, { "a:string,b": 1 }]);
    expect(shape.kind).toBe("array");
    if (shape.kind !== "array") return;
    expect(shape.item.kind).toBe("union");
    if (shape.item.kind !== "union") return;
    expect(shape.item.variants).toHaveLength(3);
  });

  it("still dedupes identical object variants", () => {
    const shape = extractShape(["x", { a: "s" }, { a: "t" }]);
    expect(shape.kind).toBe("array");
    if (shape.kind !== "array" || shape.item.kind !== "union") return;
    expect(shape.item.variants).toHaveLength(2);
  });
});
