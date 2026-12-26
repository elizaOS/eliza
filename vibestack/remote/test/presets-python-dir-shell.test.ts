import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectTargetPresets } from "../presets.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("python owner setup dir", () => {
  it("names the owner directory in the setup shell command without letting it expand", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-preset-shell-"));
    tmpDirs.push(root);
    const dir = "apps/$(touch pwned)";
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, "pyproject.toml"), '[project]\nname = "api"\n');
    fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify({ spec: { owners: { api: { dir, lang: "python" } } } }));
    const setup = detectTargetPresets(root).setup ?? [];
    expect(setup).toContain('(cd "apps/\\$(touch pwned)" && uv sync)');
    expect(setup.join("\n")).not.toContain('cd "apps/$(touch pwned)"');
  });
});
