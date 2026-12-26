import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("structurally identical cyclic values compare equal instead of overflowing", () => {
  const a: Record<string, unknown> = { x: 1 };
  a.self = a;
  const b: Record<string, unknown> = { x: 1 };
  b.self = b;
  expect(deepEqual(a, b)).toBe(true);
  const c: Record<string, unknown> = { x: 2 };
  c.self = c;
  expect(deepEqual(a, c)).toBe(false);
});

test("a cycle is not equal to an acyclic unfolding", () => {
  const a: Record<string, unknown> = { x: 1 };
  a.self = a;
  expect(deepEqual(a, { x: 1, self: { x: 1 } })).toBe(false);
  expect(deepEqual({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
});
