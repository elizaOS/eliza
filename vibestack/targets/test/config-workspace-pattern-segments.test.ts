import { describe, expect, it } from "vitest";
import { normalizeWorkspacePatterns } from "../../config.ts";

describe("normalizeWorkspacePatterns", () => {
  it("collapses repeated slashes and dot segments so spellings dedupe", () => {
    expect(normalizeWorkspacePatterns(["packages//*", "packages/*", "packages/./*", "./packages/*", "!apps//legacy", "!apps/./legacy"]))
      .toEqual({ include: ["packages/*"], exclude: ["apps/legacy"] });
  });
  it("still drops empty and dot-only patterns and keeps globs and parents", () => {
    expect(normalizeWorkspacePatterns(["", ".", "./", "/", "packages/**", "../shared/*"]))
      .toEqual({ include: ["packages/**", "../shared/*"], exclude: [] });
  });
});
