import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

describe("resolvePackageAssets null manifest", () => {
  it("falls back to an empty manifest instead of throwing when package.json is null", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-pkg-null-"));
    fs.writeFileSync(path.join(dir, "package.json"), "null\n");
    const assets = resolvePackageAssets(dir);
    expect(assets.version).toBe("0.0.0");
    expect(assets.packageJson).toEqual({});
  });
});
