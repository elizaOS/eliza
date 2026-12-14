import { describe, expect, it } from "vitest";
import { pool } from "../../util.ts";

describe("pool concurrency", () => {
  it("still runs every item when concurrency is NaN", async () => {
    let ran = 0;
    const results = await pool([1, 2, 3], async (x) => {
      ran += 1;
      return x * 2;
    }, Number.NaN);
    expect(ran).toBe(3);
    expect(results).toEqual([2, 4, 6]);
  });

  it("runs one lane per item when concurrency is Infinity", async () => {
    let active = 0;
    let peak = 0;
    const results = await pool([1, 2, 3], async (x) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return x * 2;
    }, Number.POSITIVE_INFINITY);
    expect(peak).toBe(3);
    expect(results).toEqual([2, 4, 6]);
  });
});
