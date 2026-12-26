import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

test("a repeated --header in different casing replaces, not duplicates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emu-header-"));
  let seen: Record<string, string> = {};
  const fetchImpl = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
    seen = init?.headers ?? {};
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const code = await runEmulateCommand(
    ["capture", "--service", "svc", "--url", "https://api.example.test/customers",
     "--header", "X-Mode: first", "--header", "x-mode: second", "--json"],
    root,
    { stdout: () => {}, stderr: () => {}, fetchImpl },
  );
  expect(code).toBe(0);
  const modeKeys = Object.keys(seen).filter((k) => k.toLowerCase() === "x-mode");
  expect(modeKeys).toHaveLength(1);
  expect(seen[modeKeys[0]!]).toBe("second");
});
