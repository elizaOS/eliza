import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages", () => {
  it("reads the packages list past a byte order mark", () => {
    expect(parsePnpmWorkspacePackages("\uFEFFpackages:\n  - 'packages/*'\n  - 'apps/*'\n"))
      .toEqual(["packages/*", "apps/*"]);
    expect(parsePnpmWorkspacePackages("\uFEFFpackages: ['packages/*']\n")).toEqual(["packages/*"]);
  });
  it("still returns undefined when there is no packages key", () => {
    expect(parsePnpmWorkspacePackages("\uFEFFonlyBuiltDependencies: []\n")).toBeUndefined();
    expect(parsePnpmWorkspacePackages("packages:\n  - 'packages/*'\n")).toEqual(["packages/*"]);
  });
});
