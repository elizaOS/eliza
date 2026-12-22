import { expect, test } from "vitest";
import { pool } from "../../util.ts";

test("pool still runs every item when concurrency is not a number", async () => {
  const ran: number[] = [];
  const results = await pool([1, 2, 3], async (x) => { ran.push(x); return x * 2; }, Number.NaN);
  expect(ran).toEqual([1, 2, 3]);
  expect(results).toEqual([2, 4, 6]);
});
