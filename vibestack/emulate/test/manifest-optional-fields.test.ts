import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadManifest } from "../registry.ts";

const entry = {
  service: "stripe",
  kind: "http",
  provider: "vibestack-custom",
  baseUrlEnv: "STRIPE_BASE_URL",
  files: [],
  status: "unverified",
  contractHash: "",
};

function loadWith(patch: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-optional-"));
  try {
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "emulators", "manifest.json"),
      JSON.stringify({ version: 1, entries: [{ ...entry, ...patch }] }),
    );
    return loadManifest(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("manifest optional string fields", () => {
  it("refuses non-string or blank docsUrl/verifiedAt/capturesDir/notes", () => {
    for (const field of ["docsUrl", "verifiedAt", "capturesDir", "notes"]) {
      expect(() => loadWith({ [field]: 42 })).toThrow(`${field} must be a non-empty string`);
      expect(() => loadWith({ [field]: "  " })).toThrow(`${field} must be a non-empty string`);
    }
  });

  it("trims padded values instead of keeping the padding", () => {
    const loaded = loadWith({ docsUrl: " https://example.com/docs ", notes: " hi " });
    expect(loaded.entries[0]?.docsUrl).toBe("https://example.com/docs");
    expect(loaded.entries[0]?.notes).toBe("hi");
  });
});
