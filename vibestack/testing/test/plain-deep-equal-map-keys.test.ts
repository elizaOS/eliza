import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("deepEqual matches Map entries whose keys are structural copies", () => {
  expect(deepEqual(new Map([[{ id: 1 }, "x"]]), new Map([[{ id: 1 }, "x"]]))).toBe(true);
  expect(deepEqual(new Map([[[1, 2], "x"]]), new Map([[[1, 2], "x"]]))).toBe(true);
});

test("deepEqual still tells apart Maps that really differ", () => {
  expect(deepEqual(new Map([[{ id: 1 }, "x"]]), new Map([[{ id: 2 }, "x"]]))).toBe(false);
  expect(deepEqual(new Map([[{ id: 1 }, "x"]]), new Map([[{ id: 1 }, "y"]]))).toBe(false);
  expect(deepEqual(new Map([["a", 1]]), new Map([["a", 1]]))).toBe(true);
});
