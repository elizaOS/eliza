import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { hashAssetDirectory } from "../../alchemy.ts";

test("a symlinked asset reaches the directory hash", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-assets-"));
  try {
    const assets = path.join(root, "assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "real.txt"), "real");
    const target = path.join(root, "target.txt");
    fs.writeFileSync(target, "one");
    fs.symlinkSync(target, path.join(assets, "linked.txt"));
    const before = hashAssetDirectory(assets);
    expect(before.fileCount).toBe(2);
    fs.writeFileSync(target, "two");
    const after = hashAssetDirectory(assets);
    expect(after.fileCount).toBe(2);
    expect(after.hash).not.toBe(before.hash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
