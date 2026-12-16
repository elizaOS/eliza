import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultVersionCachePath } from "../../version-check.ts";

describe("defaultVersionCachePath", () => {
  it("ignores a relative XDG_CACHE_HOME instead of caching under the cwd", () => {
    expect(defaultVersionCachePath({ XDG_CACHE_HOME: "relative/cache" })).toBe(
      path.join(os.homedir(), ".cache", "vibestack", "latest-release.json"),
    );
  });
  it("keeps an absolute XDG_CACHE_HOME", () => {
    const base = path.resolve("xdg-cache-test");
    expect(defaultVersionCachePath({ XDG_CACHE_HOME: base })).toBe(path.join(base, "vibestack", "latest-release.json"));
  });
});
