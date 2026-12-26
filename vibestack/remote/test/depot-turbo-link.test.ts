import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { linkTurboCache } from "../depot.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("linkTurboCache", () => {
  it("remakes a wiped depot target instead of reporting a dangling link as linked", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-turbo-link-"));
    dirs.push(root);
    const worktree = path.join(root, "wt");
    const target = path.join(root, "depot", "turbo", "repo");
    fs.mkdirSync(worktree, { recursive: true });
    spawnSync("git", ["init", "-q", worktree]);
    fs.writeFileSync(path.join(worktree, ".gitignore"), ".turbo/cache\n");
    expect(linkTurboCache(worktree, target)).toBe(true);
    expect(fs.statSync(path.join(worktree, ".turbo", "cache")).isDirectory()).toBe(true);
    fs.rmSync(target, { recursive: true, force: true });
    expect(linkTurboCache(worktree, target)).toBe(true);
    expect(fs.statSync(path.join(worktree, ".turbo", "cache")).isDirectory()).toBe(true);
  });
});
