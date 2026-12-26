import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

const capture = {
  version: 1,
  capturedAt: "2026-01-01T00:00:00.000Z",
  request: { method: "GET", url: "https://api.example.test/customers", headers: {} },
  response: { status: 200, contentType: "application/json", headers: {}, body: { ok: true } },
  shape: { status: 200, contentType: "application/json", body: { kind: "object", fields: { ok: { kind: "boolean" } } } },
};

test("verify keeps a query-only --emulator-url instead of dropping its search", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emu-url-query-"));
  fs.writeFileSync(path.join(root, "cap.json"), JSON.stringify(capture));
  let seenUrl = "";
  const fetchImpl = (async (url: unknown) => {
    seenUrl = String(url);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const code = await runEmulateCommand(
    ["verify", "--service", "svc", "--capture", "cap.json",
     "--emulator-url", "https://emu.example.test/?mode=seeded", "--json"],
    root,
    { stdout: () => {}, stderr: () => {}, fetchImpl },
  );
  expect(code).toBe(0);
  expect(seenUrl).toBe("https://emu.example.test/?mode=seeded");
});
