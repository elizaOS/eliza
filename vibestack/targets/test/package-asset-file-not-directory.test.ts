import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { resolvePackageAssets } from "../../skill-links.ts";

describe("resolvePackageAssets asset files that are not files", () => {
  it("falls back to the package files when the bundled paths are directories", () => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-asset-file-"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "vibestack", version: "1.2.3" }));
    fs.mkdirSync(path.join(pkg, "assets/AGENTS.md"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "assets/claude-settings.json"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "AGENTS.md"), "# agents\n");
    fs.mkdirSync(path.join(pkg, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(pkg, ".agents/claude-settings.json"), "{}\n");
    const assets = resolvePackageAssets(pkg);
    expect(assets.agentsMd).toEqual(path.join(pkg, "AGENTS.md"));
    expect(assets.claudeSettings).toEqual(path.join(pkg, ".agents/claude-settings.json"));
  });
});
