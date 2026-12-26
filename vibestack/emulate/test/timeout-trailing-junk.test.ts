import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("--timeout with trailing junk", () => {
  it.each(["100abc", "1.9", "1e4", "+100"])("refuses --timeout %s as a usage error", async (raw) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-junk-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["stop", "--timeout", raw], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("--timeout must be a positive integer");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("still accepts a plain positive integer", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "timeout-ok-"));
    try {
      expect(await runEmulateCommand(["stop", "--timeout", "100"], root, {
        stdout: () => {}, stderr: () => {},
      })).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
