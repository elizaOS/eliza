import { describe, expect, it } from "vitest";
import { isExploreExcludedPath } from "../../explore.ts";

describe("isExploreExcludedPath", () => {
  it("excludes a python test file wherever it sits", () => {
    expect(isExploreExcludedPath("test_foo.py")).toBe(true);
    expect(isExploreExcludedPath("src/foo_test.py")).toBe(true);
    expect(isExploreExcludedPath("src/foo.py")).toBe(false);
  });
});
