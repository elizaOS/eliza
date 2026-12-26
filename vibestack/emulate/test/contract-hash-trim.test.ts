import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { loadManifest } from "../registry.ts";

test("loadManifest trims a padded contractHash", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "contract-hash-trim-"));
  try {
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "emulators", "manifest.json"),
      JSON.stringify({
        version: 1,
        entries: [{
          service: "svc",
          kind: "http",
          provider: "vibestack-custom",
          baseUrlEnv: "SVC_BASE_URL",
          files: ["emulator.ts"],
          status: "verified",
          contractHash: "  abc123  ",
        }],
      }),
    );
    expect(loadManifest(root).entries[0]?.contractHash).toBe("abc123");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
