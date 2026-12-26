import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runLocal } from "../machine.ts";

describe("runLocal", () => {
  it("runs the real binary past a directory of the same name on PATH", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-real-binary-"));
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    fs.mkdirSync(path.join(first, "tool"), { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(second, "tool"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    const pathBefore = process.env.PATH;
    const shimBefore = process.env.VIBESTACK_SHIM_DIR;
    process.env.PATH = [first, second].join(path.delimiter);
    delete process.env.VIBESTACK_SHIM_DIR;
    try {
      expect(await runLocal(["tool"], root)).toBe(7);
    } finally {
      process.env.PATH = pathBefore;
      if (shimBefore === undefined) delete process.env.VIBESTACK_SHIM_DIR;
      else process.env.VIBESTACK_SHIM_DIR = shimBefore;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
