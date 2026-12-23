import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

test("a path-like --method cannot move the default capture file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emu-method-"));
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const code = await runEmulateCommand(
    ["capture", "--service", "svc", "--url", "https://api.example.test/customers",
     "--method", "../../EVIL", "--json"],
    root,
    { stdout: () => {}, stderr: () => {}, fetchImpl },
  );
  expect(code).toBe(0);
  expect(fs.existsSync(path.join(root, "emulators", "evil-customers.json"))).toBe(false);
  expect(
    fs.existsSync(path.join(root, "emulators", "captures", "svc", "evil-customers.json")),
  ).toBe(true);
});
