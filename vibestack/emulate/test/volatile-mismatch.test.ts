import { describe, expect, it } from "vitest";
import { diffShapes } from "../verify.ts";

describe("diffShapes volatile mismatch", () => {
  it("flags a plain string where a uuid was captured, and vice versa", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(diffShapes({ id: uuid }, { id: "plain" }).ok).toBe(false);
    expect(diffShapes({ id: "plain" }, { id: uuid }).ok).toBe(false);
    expect(diffShapes({ id: uuid }, { id: "11111111-2222-4333-8444-555555555555" }).ok).toBe(true);
  });

  it("flags a plain number where a unix timestamp was captured", () => {
    expect(diffShapes({ created: 1733200000 }, { created: 42 }).ok).toBe(false);
    expect(diffShapes({ created: 1733200000 }, { created: 1700000001 }).ok).toBe(true);
  });
});
