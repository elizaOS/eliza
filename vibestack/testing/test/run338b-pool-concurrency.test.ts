import { expect, test } from "vitest";
import { pool } from "../../util.ts";

test("pooled work runs at a concurrency that is not a number", async () => {
  await expect(pool([1, 2], async (n) => n * 2, Number.NaN)).resolves.toEqual([2, 4]);
});

test("pooled work pins its infinite, fractional, and non-positive concurrency contract", async () => {
  const lanesUsed = async (concurrency: number) => {
    let active = 0;
    let peak = 0;
    const results = await pool([1, 2, 3], async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return n * 2;
    }, concurrency);
    expect(results).toEqual([2, 4, 6]);
    return peak;
  };
  await expect(lanesUsed(Number.POSITIVE_INFINITY)).resolves.toBe(1);
  await expect(lanesUsed(2.9)).resolves.toBe(2);
  await expect(lanesUsed(0)).resolves.toBe(1);
  await expect(lanesUsed(-3)).resolves.toBe(1);
});
