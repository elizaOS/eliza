import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { binDir, shareDir } from "../cli.ts";

describe("cli env directories", () => {
  afterEach(() => { delete process.env.XDG_DATA_HOME; delete process.env.VIBESTACK_BIN_DIR; });

  it("ignores a blank or relative env dir instead of resolving it against the cwd", () => {
    for (const value of ["   ", "relative/data", "./bin"]) {
      process.env.XDG_DATA_HOME = value;
      process.env.VIBESTACK_BIN_DIR = value;
      expect(shareDir()).toBe(path.join(os.homedir(), ".local", "share", "vibestack", "remote"));
      expect(binDir()).toBe(path.join(os.homedir(), ".local", "bin"));
    }
  });

  it("keeps a trimmed absolute env dir", () => {
    process.env.XDG_DATA_HOME = " /tmp/xdg-data ";
    process.env.VIBESTACK_BIN_DIR = "/tmp/vibestack-bin";
    expect(shareDir()).toBe("/tmp/xdg-data/vibestack/remote");
    expect(binDir()).toBe("/tmp/vibestack-bin");
  });
});
