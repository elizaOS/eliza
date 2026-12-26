import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("blank service in start/stop/ps", () => {
  it("refuses a whitespace-only --service in ps instead of listing nothing", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "blankps-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["ps", "--service", "   "], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("ps requires a non-blank service name");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a whitespace-only positional service in stop", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "blankstop-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["stop", "  "], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("stop requires a non-blank service name");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("trims a padded service name in start before the manifest lookup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "padstart-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["start", "--service", " stripe "], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(1);
      expect(stderr.join("\n")).toContain('"stripe"');
      expect(stderr.join("\n")).not.toContain('" stripe "');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
