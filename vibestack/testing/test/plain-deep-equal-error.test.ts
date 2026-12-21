import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("errors compare by name, message and cause, not by enumerable keys", () => {
  expect(deepEqual(new Error("boom"), new Error("boom"))).toBe(true);
  expect(deepEqual(new Error("boom"), new Error("bust"))).toBe(false);
  expect(deepEqual(new TypeError("boom"), new Error("boom"))).toBe(false);
  expect(deepEqual(new Error("boom"), {})).toBe(false);
  expect(deepEqual({ err: new Error("boom") }, { err: new Error("bust") })).toBe(false);
  expect(deepEqual(new Error("boom", { cause: 1 }), new Error("boom", { cause: 2 }))).toBe(false);
});
