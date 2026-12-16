import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages", () => {
  it("reads a block sequence written at the margin", () => {
    expect(parsePnpmWorkspacePackages("packages:\n- apps/*\n- 'packages/*'\ncatalog:\n  react: ^19\n")).toEqual(["apps/*", "packages/*"]);
  });
  it("still reads an indented sequence and stops at the next key", () => {
    expect(parsePnpmWorkspacePackages("packages:\n  - apps/*\nonlyBuiltDependencies:\n  - esbuild\n")).toEqual(["apps/*"]);
  });
});
