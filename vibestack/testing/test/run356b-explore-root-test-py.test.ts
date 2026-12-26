import { describe, expect, it } from "vitest";
import { isExploreExcludedPath } from "../../explore.ts";

describe("explore excluded paths", () => {
  it("excludes a Python test file at the project root", () => {
    expect(isExploreExcludedPath("test_foo.py")).toBe(true);
    expect(isExploreExcludedPath("foo_test.py")).toBe(true);
    expect(isExploreExcludedPath("tests/test_foo.py")).toBe(true);
    expect(isExploreExcludedPath("src/foo.py")).toBe(false);
  });
});
