import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace-only --service", () => {
  it("is refused by capture and verify instead of being used as a name", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "service-whitespace-"));
    try {
      const stderr: string[] = [];
      const io = { stdout: () => {}, stderr: (line: string) => stderr.push(line) };
      expect(
        await runEmulateCommand(
          ["capture", "--service", "   ", "--url", "https://api.example.com/v1"],
          root,
          io,
        ),
      ).toBe(1);
      expect(stderr.join("\n")).toContain("capture requires --service");

      stderr.length = 0;
      expect(
        await runEmulateCommand(
          ["verify", "--service", "  ", "--capture", "c.json", "--emulator-url", "http://localhost:9"],
          root,
          io,
        ),
      ).toBe(1);
      expect(stderr.join("\n")).toContain("verify requires --service");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
