import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadManifest } from "../registry.ts";

describe("duplicate manifest services", () => {
  it("refuses a manifest listing one service twice", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dupe-manifest-"));
    try {
      const entry = {
        service: "stripe",
        kind: "http",
        provider: "vibestack-custom",
        baseUrlEnv: "STRIPE_BASE_URL",
        files: [],
        status: "unverified",
        contractHash: "",
      };
      fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "emulators", "manifest.json"),
        JSON.stringify({ version: 1, entries: [entry, { ...entry, service: " stripe " }] }),
      );
      expect(() => loadManifest(root)).toThrow('duplicate emulator service "stripe"');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
