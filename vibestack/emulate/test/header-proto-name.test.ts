import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

test("a --header named __proto__ is sent, not silently dropped", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emu-header-proto-"));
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
     "--header", "__proto__: marker", "--header", "X-A: 1", "--json"],
    root,
    { stdout: () => {}, stderr: () => {}, fetchImpl },
  );
  expect(code).toBe(0);
  expect(Object.hasOwn(seen, "__proto__")).toBe(true);
  expect(seen["__proto__"]).toBe("marker");
  expect(seen["X-A"]).toBe("1");
});
