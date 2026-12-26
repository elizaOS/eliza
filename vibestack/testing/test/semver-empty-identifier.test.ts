import { expect, test } from "vitest";
import { parseSemver } from "../../version-check.ts";

test("a version with an empty identifier or a padded core number is not semver", () => {
  expect(parseSemver("1.0.0-alpha..1")).toBeUndefined();
  expect(parseSemver("1.0.0-alpha.")).toBeUndefined();
  expect(parseSemver("1.0.0+build..1")).toBeUndefined();
  expect(parseSemver("01.2.3")).toBeUndefined();
  expect(parseSemver("1.02.3")).toBeUndefined();
  expect(parseSemver("v1.2.3-alpha.1+build.5")?.raw).toBe("1.2.3-alpha.1");
  expect(parseSemver("0.0.0")?.raw).toBe("0.0.0");
});
