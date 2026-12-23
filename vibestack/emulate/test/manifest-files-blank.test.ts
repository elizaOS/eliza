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
  files: ["emulators/stripe.ts"],
  status: "unverified",
  contractHash: "",
};

function loadWith(files: unknown) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-files-"));
  try {
    fs.mkdirSync(path.join(root, "emulators"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "emulators", "manifest.json"),
      JSON.stringify({ version: 1, entries: [{ ...entry, files }] }),
    );
    return loadManifest(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("manifest entry files", () => {
  it("refuses empty, blank, and dot-only file paths", () => {
    for (const files of [[""], ["   "], ["./"], ["emulators/stripe.ts", " "]]) {
      expect(() => loadWith(files)).toThrow("files must contain only non-empty paths");
    }
  });

  it("trims padded file paths instead of keeping the padding", () => {
    expect(loadWith([" emulators/stripe.ts "]).entries[0]?.files).toEqual([
      "emulators/stripe.ts",
    ]);
  });
});
