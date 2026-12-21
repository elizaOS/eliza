import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("dates compare by instant, not by their (empty) own keys", () => {
  expect(deepEqual(new Date(0), new Date(0))).toBe(true);
  expect(deepEqual(new Date(0), new Date(99_999))).toBe(false);
  expect(deepEqual({ at: new Date(0) }, { at: new Date(1) })).toBe(false);
  expect(deepEqual(new Date(0), {})).toBe(false);
});
