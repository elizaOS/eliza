import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages", () => {
  it("unescapes a double-quoted scalar", () => {
    expect(parsePnpmWorkspacePackages('packages:\n  - "a\\"b"\n  - "c\\\\d"\n')).toEqual(['a"b', "c\\d"]);
  });
});
