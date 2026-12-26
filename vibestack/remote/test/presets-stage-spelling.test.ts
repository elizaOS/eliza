import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectTargetPresets } from "../presets.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function project(config: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-preset-stage-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "pyproject.toml"), "[project]\nname = \"x\"\n");
  fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify(config));
  return root;
}

describe("detectTargetPresets stage spelling", () => {
  it("provisions the type checker a padded, capitalised stage names", () => {
    const preset = detectTargetPresets(project({ stages: { types: " Pyright " } }));
    expect(preset.provision).toContain("which pyright || uv tool install pyright");
  });

  it("provisions the audit a capitalised verify stage names", () => {
    const preset = detectTargetPresets(project({ stages: { types: "mypy", verify: "AUDIT" } }));
    expect(preset.provision).toContain("which pip-audit || uv tool install pip-audit");
    expect(preset.provision).toContain("which mypy || uv tool install mypy");
  });
});
