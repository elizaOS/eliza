import { afterEach, describe, expect, it } from "vitest";
import { lingerDir, runtimeDir } from "../box.ts";

describe("box env directories", () => {
  afterEach(() => { delete process.env.VS_LINGER_DIR; delete process.env.XDG_RUNTIME_DIR; });
  it("ignores a blank or relative env dir instead of resolving it against the cwd", () => {
    for (const value of ["   ", "relative/linger", "./run"]) {
      process.env.VS_LINGER_DIR = value;
      process.env.XDG_RUNTIME_DIR = value;
      expect(lingerDir()).toBe("/var/lib/systemd/linger");
      expect(runtimeDir(1000)).toBe("/run/user/1000");
    }
  });
  it("keeps a trimmed absolute env dir", () => {
    process.env.VS_LINGER_DIR = " /tmp/linger ";
    process.env.XDG_RUNTIME_DIR = "/tmp/runtime";
    expect(lingerDir()).toBe("/tmp/linger");
    expect(runtimeDir(1000)).toBe("/tmp/runtime");
  });
});
