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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manifest-entry-"));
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

describe("manifest entry validation", () => {
  it("refuses a blank baseUrlEnv and trims a padded one", () => {
    expect(() => loadWith({ baseUrlEnv: "  " })).toThrow("baseUrlEnv must be a non-empty string");
    expect(loadWith({ baseUrlEnv: " STRIPE_BASE_URL " }).entries[0]?.baseUrlEnv).toBe(
      "STRIPE_BASE_URL",
    );
  });

  it("refuses malformed verifiedEndpoints instead of dropping them", () => {
    expect(() => loadWith({ verifiedEndpoints: "GET /v1/charges" })).toThrow(
      "verifiedEndpoints must be an array of non-empty strings",
    );
    expect(() => loadWith({ verifiedEndpoints: ["GET /v1/charges", 42] })).toThrow(
      "verifiedEndpoints must be an array of non-empty strings",
    );
  });
});
