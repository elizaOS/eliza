import { describe, expect, it } from "vitest";
import { pool } from "../../util.ts";

describe("pool concurrency", () => {
  it("still runs every item when concurrency is NaN", async () => {
    const seen: number[] = [];
    const out = await pool([1, 2, 3], async (n) => { seen.push(n); return n * 2; }, Number.NaN);
    expect(out).toEqual([2, 4, 6]);
    expect(seen).toEqual([1, 2, 3]);
  });
});
