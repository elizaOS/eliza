import { describe, expect, it } from "vitest";
import { compareSemver, parseSemver } from "../../version-check.ts";

describe("version-check prerelease identifiers", () => {
  it("orders numeric prerelease identifiers past the safe-integer range", () => {
    const lower = parseSemver("1.0.0-9007199254740992")!;
    const higher = parseSemver("1.0.0-9007199254740993")!;
    expect(compareSemver(lower, higher)).toBe(-1);
    expect(compareSemver(higher, lower)).toBe(1);
  });

  it("rejects empty prerelease and build identifiers", () => {
    expect(parseSemver("1.0.0-alpha..1")).toBeUndefined();
    expect(parseSemver("1.0.0-alpha.")).toBeUndefined();
    expect(parseSemver("1.0.0+build..1")).toBeUndefined();
    expect(parseSemver("1.0.0-alpha.1+build.1")?.prerelease).toBe("alpha.1");
  });
});
