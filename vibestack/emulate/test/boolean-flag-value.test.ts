import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("boolean flag =value form", () => {
  it("accepts --json=true as JSON output, not an unknown option", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "boolflag-"));
    try {
      const stdout: string[] = [];
      expect(await runEmulateCommand(["audit", "--json=true"], root, {
        stdout: (l: string) => stdout.push(l), stderr: () => {},
      })).toBe(0);
      expect(JSON.parse(stdout.join("\n")).ok).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("accepts --json=false as plain output", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "boolflag2-"));
    try {
      const stdout: string[] = [];
      expect(await runEmulateCommand(["audit", "--json=false"], root, {
        stdout: (l: string) => stdout.push(l), stderr: () => {},
      })).toBe(0);
      expect(stdout.join("\n")).not.toContain('"ok"');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a non-boolean value with a usage error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "boolflag3-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["audit", "--json=yes"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("--json expects true or false");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
