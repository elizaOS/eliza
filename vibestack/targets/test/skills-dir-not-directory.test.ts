import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

describe("resolvePackageAssets skills paths that are not directories", () => {
  it("does not list a bundled skills path that is a file", () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skills-file-"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "vibestack", version: "1.2.3" }));
    fs.mkdirSync(path.join(pkg, "assets"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "assets/skills"), "not a directory\n");
    expect(resolvePackageAssets(pkg).skillsDirs).toEqual([]);
  });

  it("does not list a package skills path that is a file", () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skills-file-"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "vibestack", version: "1.2.3" }));
    fs.mkdirSync(path.join(pkg, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(pkg, ".agents/skills"), "not a directory\n");
    expect(resolvePackageAssets(pkg).skillsDirs).toEqual([]);
  });
});
