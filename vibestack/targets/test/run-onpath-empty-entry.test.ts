import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onPath } from "../../run.ts";

const savedPath = process.env.PATH;
const savedCwd = process.cwd();
afterEach(() => {
  process.env.PATH = savedPath;
  process.chdir(savedCwd);
});

describe("onPath", () => {
  it("reads an empty PATH entry as the current directory, in order", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onpath-"));
    const tool = path.join(dir, "vibestack-probe-tool");
    fs.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    process.chdir(dir);
    process.env.PATH = ["", "/nonexistent"].join(path.delimiter);
    expect(onPath("vibestack-probe-tool")).toBe(`.${path.sep}vibestack-probe-tool`);
    process.env.PATH = ["/nonexistent", ""].join(path.delimiter);
    expect(onPath("vibestack-probe-tool")).toBe(`.${path.sep}vibestack-probe-tool`);
  });
  it("finds nothing on an empty or unset PATH", () => {
    process.env.PATH = "";
    expect(onPath("vibestack-probe-tool")).toBeUndefined();
    delete process.env.PATH;
    expect(onPath("vibestack-probe-tool")).toBeUndefined();
  });
});
