import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("duplicate single-value flags", () => {
  it("rejects a repeated --service instead of silently keeping the last", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dupe-flag-"));
    try {
      const lines: string[] = [];
      const code = await runEmulateCommand(
        ["capture", "--service", "stripe", "--service", "openai", "--url", "https://api.example.com/x"],
        root,
        { stdout: (line: string) => lines.push(line), stderr: (line: string) => lines.push(line) },
      );
      expect(code).toBe(2);
      expect(lines.join("\n")).toContain("--service may only be given once");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
