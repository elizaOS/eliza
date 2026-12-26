import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("deepEqual does not call a sparse array equal to a populated one", () => {
  expect(deepEqual([, ,], [1, 2])).toBe(false);
  expect(deepEqual([,], [undefined])).toBe(false);
  expect(deepEqual([1, , 3], [1, undefined, 3])).toBe(false);
});

test("deepEqual still matches sparse and dense arrays that really match", () => {
  expect(deepEqual([1, , 3], [1, , 3])).toBe(true);
  expect(deepEqual([1, undefined, 3], [1, undefined, 3])).toBe(true);
  expect(deepEqual([{ x: 1 }], [{ x: 1 }])).toBe(true);
});
