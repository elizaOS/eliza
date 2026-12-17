import { expect, test } from "vitest";
import { compareSemver, parseSemver } from "../../version-check.ts";

test("prerelease numbers compare by value, not spelling", () => {
  expect(compareSemver(parseSemver("1.0.0-01")!, parseSemver("1.0.0-1")!)).toBe(0);
  expect(compareSemver(parseSemver("1.0.0-1")!, parseSemver("1.0.0-01")!)).toBe(0);
  expect(compareSemver(parseSemver("1.0.0-2")!, parseSemver("1.0.0-10")!)).toBe(-1);
});
