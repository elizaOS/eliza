import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

describe("resolvePackageAssets package.json with a byte-order mark", () => {
  it("reads the version instead of throwing on the BOM", () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-bom-"));
    fs.writeFileSync(path.join(pkg, "package.json"), "\uFEFF" + JSON.stringify({ name: "vibestack", version: "1.2.3" }));
    expect(resolvePackageAssets(pkg).version).toEqual("1.2.3");
  });
});
