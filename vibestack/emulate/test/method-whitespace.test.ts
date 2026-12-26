import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in --method", () => {
  it("refuses a whitespace-only --method in capture and verify", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "method-whitespace-"));
    try {
      const stderr: string[] = [];
      const io = { stdout: () => {}, stderr: (line: string) => stderr.push(line) };
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.com/v1", "--method", "   "],
          root,
          io,
        ),
      ).toBe(2);
      expect(stderr.join("\n")).toContain("--method must be a non-empty string");

      stderr.length = 0;
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "c.json", "--emulator-url", "http://localhost:9", "--method", "  "],
          root,
          io,
        ),
      ).not.toBe(0);
      expect(stderr.join("\n")).toContain("--method must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --method instead of handing it to fetch as-is", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "method-padded-"));
    try {
      const methods: string[] = [];
      const fetchImpl = (async (_url: unknown, init?: { method?: string }) => {
        methods.push(init?.method ?? "");
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.com/v1", "--method", " get "],
          root,
          { stdout: () => {}, stderr: () => {}, fetchImpl },
        ),
      ).toBe(0);
      expect(methods).toEqual(["GET"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
