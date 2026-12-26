import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("blank --method", () => {
  it("refuses a blank capture method before any request", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "blank-method-"));
    const stderr: string[] = [];
    let fetched = false;
    try {
      const code = await runEmulateCommand(
        ["capture", "--service", "stripe", "--url", "https://example.test/x", "--method", "   "],
        root,
        {
          stdout: () => {}, stderr: (l: string) => stderr.push(l),
          fetchImpl: (async () => { fetched = true; throw new Error("must not fetch"); }) as typeof fetch,
        },
      );
      expect(code).toBe(2);
      expect(stderr.join("\n")).toContain("--method must not be blank");
      expect(fetched).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a blank verify method instead of overriding the capture method", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "blank-method2-"));
    const stderr: string[] = [];
    try {
      fs.writeFileSync(path.join(root, "cap.json"), "{}");
      const code = await runEmulateCommand(
        ["verify", "--service", "stripe", "--capture", "cap.json",
         "--emulator-url", "http://127.0.0.1:9", "--method", ""],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l) },
      );
      expect(code).toBe(2);
      expect(stderr.join("\n")).toContain("--method must not be blank");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
