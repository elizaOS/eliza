import { describe, expect, it } from "vitest";
import { diffShapes, extractShape } from "../verify.ts";

describe("extractShape __proto__ field", () => {
  it("keeps an own __proto__ key from a JSON payload as a field", () => {
    const shape = extractShape(JSON.parse('{"__proto__":1,"a":"x"}'));
    if (shape.kind !== "object") throw new Error("expected object shape");
    expect(Object.hasOwn(shape.fields, "__proto__")).toBe(true);
    expect(shape.fields["__proto__"]).toEqual({ kind: "number" });
    expect(shape.fields.a).toEqual({ kind: "string" });
  });

  it("reports a missing __proto__ field instead of matching without it", () => {
    const result = diffShapes(JSON.parse('{"__proto__":1}'), {});
    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.kind)).toContain("missing-key");
  });
});
