import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("invalid --header flags", () => {
  it("refuses a header name with a space before fetching", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "header-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(await runEmulateCommand(
        ["capture", "--service", "svc", "--url", "https://example.com", "--header", "Bad Name: x"],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l),
          fetchImpl: (async () => { fetched = true; return new Response("{}"); }) as typeof fetch },
      )).toBe(1);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain('invalid header name "Bad Name"');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a header value containing a line break before fetching", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "header2-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(await runEmulateCommand(
        ["capture", "--service", "svc", "--url", "https://example.com", "--header", "X-Test: a\r\nInjected: b"],
        root,
        { stdout: () => {}, stderr: (l: string) => stderr.push(l),
          fetchImpl: (async () => { fetched = true; return new Response("{}"); }) as typeof fetch },
      )).toBe(1);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain("cannot contain line breaks");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
