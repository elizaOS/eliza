import { describe, expect, it } from "vitest";
import { slotWant } from "../../run.ts";

describe("slot request finite guard", () => {
  it("clamps a finite request to the limit", () => {
    expect(slotWant(undefined, 8)).toBe(1);
    expect(slotWant(3, 8)).toBe(3);
    expect(slotWant(99, 8)).toBe(8);
    expect(slotWant(0, 8)).toBe(1);
    expect(slotWant(2.9, 8)).toBe(2);
  });

  it("asks for one slot on a non-finite request", () => {
    expect(slotWant(Number.NaN, 8)).toBe(1);
    expect(slotWant(Number.POSITIVE_INFINITY, 8)).toBe(1);
    expect(slotWant(Number.NEGATIVE_INFINITY, 8)).toBe(1);
    expect(slotWant(4, Number.NaN)).toBe(1);
  });
});
