import { describe, expect, it } from "vitest";
import { originalColumn } from "../../parse.ts";

describe("originalColumn range", () => {
  it("names no column outside the tangled text", () => {
    expect(originalColumn("abc", "abc", 1, 0)).toBeUndefined();
    expect(originalColumn("abc", "abc", 0, -1)).toBeUndefined();
    expect(originalColumn("abc", "abc", 0, 1.5)).toBeUndefined();
    expect(originalColumn("abc", "abc", 0, 4)).toBeUndefined();
    expect(originalColumn("abc", "aXbc", 0, 2)).toBe(1);
    expect(originalColumn("abc", "abc", 0, 3)).toBe(3);
  });
});
