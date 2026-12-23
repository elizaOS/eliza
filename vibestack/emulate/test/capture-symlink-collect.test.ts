import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

const capture = {
  version: 1,
  capturedAt: "2026-01-01T00:00:00.000Z",
  request: { method: "GET", url: "https://api.example.test/customers", headers: {} },
  response: { status: 200, contentType: "application/json", headers: { "content-type": "application/json" }, body: { ok: true } },
  shape: { status: 200, contentType: "application/json", body: { kind: "object", fields: { ok: { kind: "boolean" } } } },
};

test("verify over a directory follows symlinked capture files and dirs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "emu-cap-link-"));
  const realDir = path.join(root, "real");
  const capsDir = path.join(root, "caps");
  fs.mkdirSync(realDir);
  fs.mkdirSync(capsDir);
  fs.writeFileSync(path.join(realDir, "a.json"), JSON.stringify(capture));
  fs.writeFileSync(path.join(root, "b.json"), JSON.stringify(capture));
  fs.symlinkSync(path.join(root, "b.json"), path.join(capsDir, "linked.json"));
  fs.symlinkSync(realDir, path.join(capsDir, "linked-dir"));
  fs.symlinkSync(capsDir, path.join(capsDir, "loop"));
  const out: string[] = [];
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const code = await runEmulateCommand(
    ["verify", "--service", "svc", "--capture", "caps",
     "--emulator-url", "https://emu.example.test", "--json"],
    root,
    { stdout: (c) => out.push(c), stderr: () => {}, fetchImpl },
  );
  expect(code).toBe(0);
  const parsed = JSON.parse(out.join("")) as { count: number };
  expect(parsed.count).toBe(2);
});
