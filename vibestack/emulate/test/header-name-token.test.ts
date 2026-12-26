import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("--header names that are not HTTP tokens", () => {
  it("refuses an internal-space or separator header name before any fetch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "header-token-"));
    try {
      for (const header of ["Bad Key: v", "X@Test: v"]) {
        const stderr: string[] = [];
        let fetched = false;
        const fetchImpl = (async () => {
          fetched = true;
          return new Response("{}");
        }) as typeof fetch;
        expect(
          await runEmulateCommand(
            ["capture", "--service", "stripe", "--url", "https://api.example.com/v1", "--header", header],
            root,
            { stdout: () => {}, stderr: (line: string) => stderr.push(line), fetchImpl },
          ),
        ).not.toBe(0);
        expect(stderr.join("\n")).toContain("header name must be a valid HTTP token");
        expect(fetched).toBe(false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("still accepts a padded valid header name", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "header-padded-"));
    try {
      const seen: unknown[] = [];
      const fetchImpl = (async (_url: unknown, init?: { headers?: unknown }) => {
        seen.push(init?.headers);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.com/v1", "--header", " X-Test : v "],
          root,
          { stdout: () => {}, stderr: () => {}, fetchImpl },
        ),
      ).toBe(0);
      expect(seen).toEqual([{ "X-Test": "v" }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
