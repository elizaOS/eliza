import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cacheDir, configDir } from "../machine.ts";

describe("XDG base directories", () => {
  afterEach(() => { delete process.env.XDG_CONFIG_HOME; delete process.env.XDG_CACHE_HOME; });

  it("ignores a blank or relative base instead of resolving it against the cwd", () => {
    for (const value of ["   ", "relative/config", "./cache"]) {
      process.env.XDG_CONFIG_HOME = value;
      process.env.XDG_CACHE_HOME = value;
      expect(configDir()).toBe(path.join(os.homedir(), ".config", "vibestack"));
      expect(cacheDir()).toBe(path.join(os.homedir(), ".cache", "vibestack", "remote"));
    }
  });

  it("keeps an absolute base", () => {
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config";
    process.env.XDG_CACHE_HOME = "/tmp/xdg-cache";
    expect(configDir()).toBe("/tmp/xdg-config/vibestack");
    expect(cacheDir()).toBe("/tmp/xdg-cache/vibestack/remote");
  });
});
