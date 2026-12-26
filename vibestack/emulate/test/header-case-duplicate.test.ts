import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("capture headers", () => {
  it("lets a later header replace an earlier case variant", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "header-dupe-"));
    try {
      let sent: Record<string, string> = {};
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        sent = { ...((init?.headers ?? {}) as Record<string, string>) };
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const code = await runEmulateCommand(
        [
          "capture", "--service", "stripe", "--url", "https://api.example.com/customers",
          "--header", "X-Request-Id: first", "--header", "x-request-id: second", "--json",
        ],
        root,
        { stdout: () => {}, fetchImpl },
      );
      expect(code).toBe(0);
      expect(sent).toEqual({ "x-request-id": "second" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
