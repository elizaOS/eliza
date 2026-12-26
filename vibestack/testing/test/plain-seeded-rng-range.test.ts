import { expect, test } from "vitest";
import { SeededRng } from "../plain-properties.ts";

test("an empty pick and an inverted range fail loudly instead of inventing a value", () => {
  const rng = new SeededRng(7);
  expect(() => rng.pick([])).toThrow(RangeError);
  expect(() => rng.int(5, 4)).toThrow(RangeError);
  expect(() => rng.int(0, Number.NaN)).toThrow(RangeError);
});

test("valid ranges stay inclusive and in bounds", () => {
  const rng = new SeededRng(7);
  expect(rng.int(3, 3)).toBe(3);
  for (let i = 0; i < 50; i += 1) {
    const value = rng.int(-2, 2);
    expect(value).toBeGreaterThanOrEqual(-2);
    expect(value).toBeLessThanOrEqual(2);
  }
  expect(["a", "b"]).toContain(rng.pick(["a", "b"]));
});
