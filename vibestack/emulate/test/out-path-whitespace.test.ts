import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in capture --out", () => {
  it("refuses a whitespace-only --out as a usage error before fetching", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "out-blank-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.test/v1", "--out", "   "],
          root,
          {
            stdout: () => {},
            stderr: (line: string) => stderr.push(line),
            fetchImpl: async () => {
              fetched = true;
              return new Response("{}", { headers: { "content-type": "application/json" } });
            },
          },
        ),
      ).toBe(2);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain("--out must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --out instead of writing a spaced filename", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "out-padded-"));
    try {
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.test/v1", "--out", " captures/a.json "],
          root,
          {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: async () =>
              new Response(JSON.stringify({ ok: true }), {
                headers: { "content-type": "application/json" },
              }),
          },
        ),
      ).toBe(0);
      expect(fs.existsSync(path.join(root, "captures", "a.json"))).toBe(true);
      expect(fs.existsSync(path.join(root, " captures"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
