import { describe, expect, it } from "vitest";
import { parsePnpmWorkspacePackages } from "../../config.ts";

describe("parsePnpmWorkspacePackages", () => {
  it("does not let an apostrophe in a plain scalar swallow the comment", () => {
    expect(parsePnpmWorkspacePackages("packages:\n  - it's-here # comment\n  - \"quoted # kept\"\n")).toEqual(["it's-here", "quoted # kept"]);
  });
});
