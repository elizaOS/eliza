import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("whitespace in capture --url", () => {
  it("refuses a whitespace-only --url as a usage error without fetching", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "url-blank-"));
    try {
      const stderr: string[] = [];
      let fetched = false;
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "   "],
          root,
          {
            stdout: () => {},
            stderr: (line: string) => stderr.push(line),
            fetchImpl: (async () => {
              fetched = true;
              return new Response("{}");
            }) as typeof fetch,
          },
        ),
      ).toBe(2);
      expect(fetched).toBe(false);
      expect(stderr.join("\n")).toContain("--url must be a non-empty string");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("trims a padded --url before fetching and recording it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "url-padded-"));
    try {
      const seen: string[] = [];
      expect(
        await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", " https://example.com/v1/charges ", "--out", "cap.json"],
          root,
          {
            stdout: () => {},
            stderr: () => {},
            fetchImpl: (async (input: string | URL | Request) => {
              seen.push(String(input));
              return new Response(JSON.stringify({ ok: true }), {
                headers: { "content-type": "application/json" },
              });
            }) as typeof fetch,
          },
        ),
      ).toBe(0);
      expect(seen).toEqual(["https://example.com/v1/charges"]);
      const capture = JSON.parse(fs.readFileSync(path.join(root, "cap.json"), "utf8")) as {
        request: { url: string };
      };
      expect(capture.request.url).toBe("https://example.com/v1/charges");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
