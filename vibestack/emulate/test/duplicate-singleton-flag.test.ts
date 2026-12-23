import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("duplicate singleton flags", () => {
  it("refuses a second --manifest instead of silently keeping the last", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dupflag-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["audit", "--manifest", "a.json", "--manifest", "b.json"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("--manifest may only be given once");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a second --service in = form too", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dupflag2-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["ps", "--service=alpha", "--service", "beta"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("--service may only be given once");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("still allows repeatable --header flags", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dupflag3-"));
    try {
      expect(await runEmulateCommand(["audit", "--header", "A: 1", "--header", "B: 2"], root, {
        stdout: () => {}, stderr: () => {},
      })).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
