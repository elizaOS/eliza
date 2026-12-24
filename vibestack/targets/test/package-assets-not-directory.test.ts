import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

function packageWith(assets: "file" | "skills-file") {
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-assets-"));
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "vibestack", version: "1.2.3" }));
  if (assets === "file") fs.writeFileSync(path.join(pkg, "assets"), "not a directory\n");
  else {
    fs.mkdirSync(path.join(pkg, "assets"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "assets/skills"), "not a directory\n");
  }
  fs.mkdirSync(path.join(pkg, ".agents/skills/foo"), { recursive: true });
  fs.writeFileSync(path.join(pkg, ".agents/skills/foo/SKILL.md"), "# foo\n");
  return pkg;
}

describe("resolvePackageAssets asset paths that are not directories", () => {
  it("falls back to the package skills when assets is a file", () => {
    const pkg = packageWith("file");
    expect(resolvePackageAssets(pkg).skillsDirs).toEqual([path.join(pkg, ".agents/skills")]);
  });

  it("falls back to the package skills when assets/skills is a file", () => {
    const pkg = packageWith("skills-file");
    expect(resolvePackageAssets(pkg).skillsDirs).toEqual([path.join(pkg, ".agents/skills")]);
  });
});
