import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in verify --path", () => {
  it("refuses a whitespace-only --path as a usage error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "path-whitespace-"));
    try {
      const stderr: string[] = [];
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "c.json", "--emulator-url", "http://localhost:9", "--path", "   "],
          root,
          { stdout: () => {}, stderr: (line: string) => stderr.push(line) },
        ),
      ).toBe(2);
      expect(stderr.join("\n")).toContain("--path must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --path instead of requesting a space-prefixed path", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "path-padded-"));
    try {
      fs.writeFileSync(
        path.join(root, "cap.json"),
        JSON.stringify({
          version: 1,
          request: { method: "GET", url: "https://api.example.com/other" },
          shape: {
            status: 200,
            contentType: "application/json",
            body: { kind: "object", fields: { ok: { kind: "boolean" } } },
          },
        }),
      );
      const urls: string[] = [];
      const fetchImpl = (async (url: unknown) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "cap.json", "--emulator-url", "http://localhost:9", "--path", " /v1/customers "],
          root,
          { stdout: () => {}, stderr: () => {}, fetchImpl },
        ),
      ).toBe(0);
      expect(urls).toEqual(["http://localhost:9/v1/customers"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
