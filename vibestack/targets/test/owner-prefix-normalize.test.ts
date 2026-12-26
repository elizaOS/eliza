import { describe, expect, it } from "@effect/vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownerConfigFor } from "../../config.ts";

describe("ownerConfigFor prefix normalization", () => {
  it("matches the configured owner for a prefix with empty or dot segments", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-owner-"));
    try {
      fs.mkdirSync(path.join(root, "apps", "foo"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "vibestack.json"),
        JSON.stringify({ spec: { owners: { app: { dir: "apps/foo", lang: "rust" } } } }),
      );
      expect(ownerConfigFor(root, "apps//foo").lang).toBe("rust");
      expect(ownerConfigFor(root, "apps/./foo").dir).toBe("apps/foo");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
