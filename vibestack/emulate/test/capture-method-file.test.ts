import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runEmulateCommand } from "../cli.ts";

describe("capture default file", () => {
  it("keeps a path-like method inside the capture directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "capture-method-"));
    try {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const chunks: string[] = [];
      const code = await runEmulateCommand(
        [
          "capture", "--service", "stripe", "--url", "https://api.example.com/customers",
          "--method", "../../evil", "--json",
        ],
        root,
        { stdout: (c) => chunks.push(c), fetchImpl },
      );
      expect(code).toBe(0);
      const outFile = (JSON.parse(chunks.join("")) as { outFile: string }).outFile;
      expect(outFile).toBe("emulators/captures/stripe/evil-customers.json");
      expect(fs.existsSync(path.join(root, outFile))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
