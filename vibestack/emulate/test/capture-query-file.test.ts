import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("capture default file", () => {
  it("keeps captures that differ only by query string in distinct files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "capture-query-"));
    try {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const outFiles: string[] = [];
      for (const limit of [1, 2]) {
        const chunks: string[] = [];
        const code = await runEmulateCommand(
          ["capture", "--service", "stripe", "--url", `https://api.example.com/customers?limit=${limit}`, "--json"],
          root,
          { stdout: (c) => chunks.push(c), fetchImpl },
        );
        expect(code).toBe(0);
        outFiles.push((JSON.parse(chunks.join("")) as { outFile: string }).outFile);
      }
      expect(outFiles[0]).not.toBe(outFiles[1]);
      for (const f of outFiles) expect(fs.existsSync(path.join(root, f))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
