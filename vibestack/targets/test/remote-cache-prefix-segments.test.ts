import { describe, expect, it } from "vitest";
import { resolvePrefix } from "../../remote-cache.ts";

describe("resolvePrefix", () => {
  it("collapses repeated slashes and dot segments", () => {
    expect(resolvePrefix("org//repo")).toBe("org/repo/");
    expect(resolvePrefix("./org/./repo/")).toBe("org/repo/");
    expect(resolvePrefix("/org/repo/")).toBe("org/repo/");
  });
  it("keeps the default and rejects a dot-only or parent prefix", () => {
    expect(resolvePrefix("")).toBe("lalalune/vibestack/");
    expect(resolvePrefix()).toBe("lalalune/vibestack/");
    expect(() => resolvePrefix(".")).toThrow();
    expect(() => resolvePrefix("a/../b")).toThrow();
  });
});
