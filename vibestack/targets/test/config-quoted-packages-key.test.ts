import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages quoted key", () => {
  it("reads the plain key as before", () => {
    expect(parsePnpmWorkspacePackages("packages:\n  - 'apps/*'\n")).toEqual(["apps/*"]);
  });
  it("reads a quoted packages key as the same key", () => {
    expect(parsePnpmWorkspacePackages('"packages":\n  - "apps/*"\n')).toEqual(["apps/*"]);
    expect(parsePnpmWorkspacePackages("'packages': ['libs/*']\n")).toEqual(["libs/*"]);
    expect(parsePnpmWorkspacePackages('"other":\n  - "apps/*"\n')).toBeUndefined();
  });
});
