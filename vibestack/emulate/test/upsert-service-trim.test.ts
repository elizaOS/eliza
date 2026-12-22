import { describe, expect, it } from "vitest";
import { upsertManifestEntry, type EmulatorEntry } from "../registry.ts";

const entry = (service: string): EmulatorEntry => ({
  service,
  kind: "http",
  provider: "emulate-builtin",
  baseUrlEnv: "SVC_URL",
  files: [],
  status: "unverified",
  contractHash: "",
});

describe("upsertManifestEntry", () => {
  it("replaces the entry its padded service name names", () => {
    const manifest = upsertManifestEntry(
      { version: 1, entries: [entry("svc")] },
      entry("  svc  "),
    );
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]?.service).toBe("svc");
  });
});
