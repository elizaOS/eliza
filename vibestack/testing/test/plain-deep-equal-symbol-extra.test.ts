import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("deepEqual compares enumerable symbol-keyed properties", () => {
  const key = Symbol("tag");
  expect(deepEqual({ a: 1, [key]: 1 }, { a: 1, [key]: 1 })).toBe(true);
  expect(deepEqual({ a: 1, [key]: 1 }, { a: 1, [key]: 2 })).toBe(false);
  expect(deepEqual({ a: 1, [key]: 1 }, { a: 1 })).toBe(false);
});

test("deepEqual compares extra own properties on arrays", () => {
  const withExtra = Object.assign([1, 2], { extra: "x" });
  expect(deepEqual(withExtra, [1, 2])).toBe(false);
  expect(deepEqual(withExtra, Object.assign([1, 2], { extra: "x" }))).toBe(true);
  expect(deepEqual([1, 2], [1, 2])).toBe(true);
});
