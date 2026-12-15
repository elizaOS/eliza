import { expect, test } from "vitest";
import { pool } from "../../util.ts";

test("pooled work runs at a concurrency that is not a number", async () => {
  await expect(pool([1, 2], async (n) => n * 2, Number.NaN)).resolves.toEqual([2, 4]);
});
