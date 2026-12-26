import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in verify --capture", () => {
  it("refuses a whitespace-only --capture as a usage error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "capture-blank-"));
    try {
      const stderr: string[] = [];
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "   ", "--emulator-url", "http://127.0.0.1:9"],
          root,
          { stdout: () => {}, stderr: (line: string) => stderr.push(line) },
        ),
      ).toBe(2);
      expect(stderr.join("\n")).toContain("--capture must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --capture instead of resolving a spaced path", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "capture-padded-"));
    try {
      fs.mkdirSync(path.join(root, "captures"));
      const stderr: string[] = [];
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", " captures ", "--emulator-url", "http://127.0.0.1:9"],
          root,
          { stdout: () => {}, stderr: (line: string) => stderr.push(line) },
        ),
      ).toBe(1);
      expect(stderr.join("\n")).toContain("No capture JSON files found in directory: captures");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
