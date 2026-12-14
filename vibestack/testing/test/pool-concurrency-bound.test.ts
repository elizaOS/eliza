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
});
