import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

describe("resolvePackageAssets invalid manifest", () => {
  it("falls back to an empty manifest instead of throwing when package.json is not valid JSON", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-pkg-invalid-"));
    fs.writeFileSync(path.join(dir, "package.json"), "{ not json\n");
    const assets = resolvePackageAssets(dir);
    expect(assets.version).toBe("0.0.0");
    expect(assets.packageJson).toEqual({});
  });
});
