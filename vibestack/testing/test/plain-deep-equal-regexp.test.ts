import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("regexps compare by source and flags, not by their (empty) own keys", () => {
  expect(deepEqual(/a+/gi, /a+/gi)).toBe(true);
  expect(deepEqual(/a+/, /b+/)).toBe(false);
  expect(deepEqual(/a+/, /a+/i)).toBe(false);
  expect(deepEqual({ pattern: /a+/ }, { pattern: /b+/ })).toBe(false);
  expect(deepEqual(/a+/, {})).toBe(false);
});
