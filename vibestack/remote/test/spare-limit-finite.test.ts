import { describe, expect, it } from "vitest";
import { spareLimit } from "../project.ts";

describe("spareLimit", () => {
  it("never names a limit past the ceiling, or no limit at all", () => {
    expect(spareLimit(100, 1000, -500)).toBe(1000);
    expect(spareLimit(100, 1000, Number.NaN)).toBe(100);
    expect(spareLimit(Number.NaN, 1000, 900)).toBe(100);
    expect(spareLimit(100, 1000, Number.POSITIVE_INFINITY)).toBe(100);
    expect(spareLimit(100, 1000, 300)).toBe(700);
    expect(spareLimit(2000, 1000, 300)).toBe(1000);
  });
});
