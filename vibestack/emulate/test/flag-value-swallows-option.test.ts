import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("value flag followed by another option", () => {
  it("refuses --manifest --json as a missing value instead of loading a manifest named --json", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flag-swallow-"));
    try {
      const stderr: string[] = [];
      expect(await runEmulateCommand(["audit", "--manifest", "--json"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
      })).toBe(2);
      expect(stderr.join("\n")).toContain("--manifest requires a value");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses --service --url instead of taking --url as the service name", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "flag-swallow2-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(await runEmulateCommand(["capture", "--service", "--url", "https://example.com"], root, {
        stdout: () => {}, stderr: (l: string) => stderr.push(l),
        fetchImpl: (async () => { fetched = true; return new Response("{}"); }) as typeof fetch,
      })).toBe(2);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain("--service requires a value");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
