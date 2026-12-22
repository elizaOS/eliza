import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("stray positional arguments", () => {
  it("rejects a positional the subcommand does not take", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "stray-positional-"));
    try {
      const lines: string[] = [];
      const io = {
        stdout: (line: string) => lines.push(line),
        stderr: (line: string) => lines.push(line),
      };
      expect(await runEmulateCommand(["audit", "stripe"], root, io)).toBe(2);
      expect(await runEmulateCommand(["start", "stripe", "openai"], root, io)).toBe(2);
      expect(
        await runEmulateCommand(["ps", "stripe", "--service", "openai"], root, io),
      ).toBe(2);
      expect(lines.join("\n")).toContain("takes no positional arguments");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
