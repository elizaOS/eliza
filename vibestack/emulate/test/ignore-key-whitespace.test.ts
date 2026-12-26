import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in verify --ignore-key", () => {
  it("refuses a whitespace-only --ignore-key as a usage error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ignore-key-blank-"));
    try {
      const stderr: string[] = [];
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "c.json", "--emulator-url", "http://localhost:9", "--ignore-key", "   "],
          root,
          { stdout: () => {}, stderr: (line: string) => stderr.push(line) },
        ),
      ).toBe(2);
      expect(stderr.join("\n")).toContain("--ignore-key must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --ignore-key so it actually ignores the key", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ignore-key-padded-"));
    try {
      fs.writeFileSync(
        path.join(root, "cap.json"),
        JSON.stringify({
          version: 1,
          request: { method: "GET", url: "https://api.example.com/v1/customers" },
          shape: {
            status: 200,
            contentType: "application/json",
            body: { kind: "object", fields: { ok: { kind: "boolean" } } },
          },
        }),
      );
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ok: true, requestStamp: 123 }), {
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      expect(
        await runEmulateCommand(
          ["verify", "--service", "stripe", "--capture", "cap.json", "--emulator-url", "http://localhost:9", "--ignore-key", " requestStamp "],
          root,
          { stdout: () => {}, stderr: () => {}, fetchImpl },
        ),
      ).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
