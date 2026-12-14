import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages", () => {
  it("reads a pattern with its yaml escapes", () => {
    const yaml = 'packages:\n  - "packages/a\\"b"\n  - "packages/\\u0062"\n';
    expect(parsePnpmWorkspacePackages(yaml)).toEqual(['packages/a"b', "packages/b"]);
  });
});
