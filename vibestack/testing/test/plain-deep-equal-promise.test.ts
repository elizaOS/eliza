import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("distinct promises are not deep-equal just because both have no keys", () => {
  expect(deepEqual(Promise.resolve(1), Promise.resolve(2))).toBe(false);
  expect(deepEqual(Promise.resolve(1), {})).toBe(false);
  expect(deepEqual({}, Promise.resolve(1))).toBe(false);
  expect(deepEqual({ p: Promise.resolve(1) }, { p: {} })).toBe(false);
});

test("the same promise reference and plain values still compare equal", () => {
  const p = Promise.resolve(1);
  expect(deepEqual(p, p)).toBe(true);
  expect(deepEqual({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
});
