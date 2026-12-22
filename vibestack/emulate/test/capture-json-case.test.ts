import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("verify capture directory", () => {
  it("includes captures whose .json extension is not lowercase", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "capture-case-"));
    try {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const dir = path.join(root, "caps");
      fs.mkdirSync(dir, { recursive: true });
      for (const name of ["a.json", "B.JSON"]) {
        const code = await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", "https://api.example.com/customers", "--out", `caps/${name}`],
          root,
          { stdout: () => {}, fetchImpl },
        );
        expect(code).toBe(0);
      }
      const chunks: string[] = [];
      const code = await runEmulateCommand(
        ["verify", "--service", "stripe", "--capture", "caps", "--emulator-url", "http://127.0.0.1:9", "--json"],
        root,
        { stdout: (c) => chunks.push(c), fetchImpl },
      );
      expect(code).toBe(0);
      expect((JSON.parse(chunks.join("")) as { count: number }).count).toBe(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
