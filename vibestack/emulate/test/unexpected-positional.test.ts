import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("unexpected positional arguments", () => {
  it("refuses a stray positional on audit instead of ignoring it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "positional-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["audit", "stray"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("unexpected argument: stray");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a second service positional on start", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "positional2-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["start", "alpha", "beta"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("unexpected argument: beta");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a positional that conflicts with --service on ps", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "positional3-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["ps", "--service", "alpha", "beta"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("unexpected argument: beta");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
