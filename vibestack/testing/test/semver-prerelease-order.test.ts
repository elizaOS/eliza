import { describe, expect, it } from "vitest";
import { compareSemver, parseSemver } from "../../version-check.ts";

describe("strict semver parsing", () => {
  it("refuses leading zeros and empty identifiers", () => {
    expect(parseSemver("01.2.3")).toBeUndefined();
    expect(parseSemver("1.0.0-alpha..1")).toBeUndefined();
    expect(parseSemver("1.0.0-01")).toBeUndefined();
    expect(parseSemver("1.0.0-alpha.1")?.prerelease).toBe("alpha.1");
  });
  it("orders numeric prerelease ids past the safe-integer range", () => {
    const a = parseSemver("1.0.0-99999999999999999998")!;
    const b = parseSemver("1.0.0-99999999999999999999")!;
    expect(compareSemver(a, b)).toBe(-1);
    expect(compareSemver(b, a)).toBe(1);
  });
});
