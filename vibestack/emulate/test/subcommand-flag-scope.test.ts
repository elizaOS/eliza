import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

async function run(args: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flag-scope-"));
  const stderr: string[] = [];
  try {
    const code = await runEmulateCommand(args, root, {
      stdout: () => {}, stderr: (l: string) => stderr.push(l),
    });
    return { code, stderr: stderr.join("\n") };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe("flags a subcommand does not take", () => {
  it.each([
    ["stop", "--manifest", "custom.json"],
    ["ps", "--timeout", "100"],
    ["audit", "--service", "stripe"],
    ["capture", "--manifest", "custom.json"],
    ["status", "--allow-extra-keys"],
  ])("refuses %s %s instead of silently ignoring it", async (...args: string[]) => {
    const { code, stderr } = await run(args);
    expect(code).toBe(2);
    expect(stderr).toContain(`unknown option for ${args[0]}: ${args[1]}`);
  });
  it("still accepts flags the subcommand documents", async () => {
    expect((await run(["audit", "--json"])).code).toBe(0);
    expect((await run(["ps", "--json"])).code).toBe(0);
  });
});
