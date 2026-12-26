import { describe, expect, it } from "vitest";
import { isAdopted } from "../adopt.ts";

describe("isAdopted", () => {
  it("admits no adoption naming a blank box or blank, repeated removals", () => {
    expect(isAdopted({ from: null, removed: [] })).toBe(true);
    expect(isAdopted({ from: "saved-box", removed: ["/work/a", "/work/b"] })).toBe(true);
    expect(isAdopted({ from: "", removed: [] })).toBe(false);
    expect(isAdopted({ from: "saved-box", removed: [""] })).toBe(false);
    expect(isAdopted({ from: "saved-box", removed: ["/work/a", "/work/a"] })).toBe(false);
  });
});
