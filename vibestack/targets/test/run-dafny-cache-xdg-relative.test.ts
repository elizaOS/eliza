import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cachedDafnyDir } from "../../run.ts";

describe("cachedDafnyDir", () => {
  it("ignores a relative XDG_CACHE_HOME instead of caching under the cwd", () => {
    expect(cachedDafnyDir({ XDG_CACHE_HOME: "relative/cache" })).toBe(
      path.join(os.homedir(), ".cache", "vibestack", "dafny", "4.11"),
    );
  });
  it("keeps an absolute XDG_CACHE_HOME", () => {
    const base = path.resolve("xdg-cache-test");
    expect(cachedDafnyDir({ XDG_CACHE_HOME: base })).toBe(path.join(base, "vibestack", "dafny", "4.11"));
  });
});
