import { describe, expect, it } from "vitest";
import { diffShapes, extractShape } from "../verify.ts";

describe("diffShapes shape descriptions", () => {
  it("names the volatile kind and field types in a missing-key message", () => {
    const expected = extractShape({
      id: "550e8400-e29b-41d4-a716-446655440000",
      meta: { count: 3 },
    });
    const result = diffShapes(expected, {});
    const messages = result.issues.map((issue) => issue.message);
    expect(messages).toContain("$.id: missing required key (expected string<uuid>)");
    expect(messages).toContain("$.meta: missing required key (expected object{count: number})");
  });

  it("still describes plain strings without a volatile suffix", () => {
    const result = diffShapes(extractShape({ name: "ada" }), {});
    expect(result.issues[0]?.message).toBe("$.name: missing required key (expected string)");
  });
});
