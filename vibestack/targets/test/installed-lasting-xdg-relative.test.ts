import path from "node:path";
import { describe, expect, it } from "vitest";
import { lastingPath } from "../../installed.ts";

describe("lastingPath", () => {
  it("ignores a relative XDG_CACHE_HOME for the toolchain record", () => {
    expect(lastingPath({ XDG_CACHE_HOME: "relative/cache" }, "/home/example"))
      .toBe(path.join("/home/example", ".cache", "vibestack", "toolchain.json"));
    expect(lastingPath({ XDG_CACHE_HOME: "/var/cache/example" }, "/home/example"))
      .toBe(path.join("/var/cache/example", "vibestack", "toolchain.json"));
  });
});
