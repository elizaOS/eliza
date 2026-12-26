import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("invalid --method flag", () => {
  it("refuses a method with a space before any fetch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "method-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(await runEmulateCommand(
        ["capture", "--service", "svc", "--url", "https://example.com/", "--method", "GE T"],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l),
          fetchImpl: (async () => { fetched = true; return new Response("{}"); }) as typeof fetch },
      )).toBe(2);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain("--method must be a valid HTTP method token");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses an empty --method= on verify before loading the capture", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "method2-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(
        ["verify", "--service", "svc", "--capture", "missing.json",
         "--emulator-url", "http://localhost:9/", "--method="],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l) },
      )).toBe(2);
      expect(stderr.join("\n")).toContain("--method must be a valid HTTP method token");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("trims and upper-cases a padded method instead of failing in fetch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "method3-"));
    try {
      let seenMethod: string | undefined;
      expect(await runEmulateCommand(
        ["capture", "--service", "svc", "--url", "https://example.com/", "--method", " get "],
        root,
        { stdout: () => {}, stderr: () => {},
          fetchImpl: (async (_url: unknown, init?: { method?: string }) => {
            seenMethod = init?.method;
            return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
          }) as typeof fetch },
      )).toBe(0);
      expect(seenMethod).toBe("GET");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
