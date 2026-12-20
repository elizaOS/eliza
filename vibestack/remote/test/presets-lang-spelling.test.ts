import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectTargetPresets } from "../presets.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function project(config: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-preset-lang-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify(config));
  return root;
}

describe("detectTargetPresets language spelling", () => {
  it("detects the preset a padded, capitalised default language names", () => {
    expect(detectTargetPresets(project({ defaults: { lang: " Python " } })).setup).toEqual(["uv sync"]);
  });

  it("detects the preset an owner's capitalised target names", () => {
    const root = project({ spec: { owners: { web: { dir: "apps/web", targets: ["TS"] } } } });
    fs.mkdirSync(path.join(root, "apps/web"), { recursive: true });
    expect(detectTargetPresets(root).setup).toEqual(["pnpm install --frozen-lockfile --prefer-offline"]);
  });
});
