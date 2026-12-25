import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keepLast, mirrorGen, publishGen } from "../../units.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("keepLast", () => {
  it("keeps the last module files but not a same-prefix directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-keep-last-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "gen", "foo.d"), { recursive: true });
    fs.writeFileSync(path.join(root, "gen", "foo.ts"), "export {};\n");
    fs.writeFileSync(path.join(root, "gen", "foo.d", "stale.txt"), "stale\n");
    fs.writeFileSync(path.join(root, "gen", "other.ts"), "export {};\n");
    publishGen(root, new Map());
    keepLast(root, "foo");
    mirrorGen(root, [], { scratch: root, ownerDirs: [] });
    expect(fs.existsSync(path.join(root, "gen", "foo.ts"))).toBe(true);
    expect(fs.existsSync(path.join(root, "gen", "foo.d"))).toBe(false);
    expect(fs.existsSync(path.join(root, "gen", "other.ts"))).toBe(false);
  });
});
