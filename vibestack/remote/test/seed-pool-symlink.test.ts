import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { seedPool } from "../warm.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-seed-pool-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENTRY = "spec-0123456789abcdef01234567.json.gz";

function poolWith(slug: string): string {
  const pool = path.join(root, `pool-${slug}`);
  fs.mkdirSync(path.join(pool, slug), { recursive: true });
  fs.writeFileSync(path.join(pool, slug, ENTRY), "entry");
  return pool;
}

describe("seeding the spec pool", () => {
  it("places no entry through a symlinked .spec-cache", () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const worktree = path.join(root, "wt-link");
    fs.mkdirSync(worktree, { recursive: true });
    fs.symlinkSync(outside, path.join(worktree, ".spec-cache"), "dir");
    expect(seedPool(poolWith(".spec-cache"), worktree, "copied")).toBe(0);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("places no entry through a symlinked ancestor of .spec-cache", () => {
    const outside = path.join(root, "outside-pkg");
    fs.mkdirSync(outside, { recursive: true });
    const worktree = path.join(root, "wt-ancestor");
    fs.mkdirSync(worktree, { recursive: true });
    fs.symlinkSync(outside, path.join(worktree, "pkg"), "dir");
    expect(seedPool(poolWith("pkg~.spec-cache"), worktree, "copied")).toBe(0);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("still seeds a plain .spec-cache inside the worktree", () => {
    const worktree = path.join(root, "wt-plain");
    fs.mkdirSync(worktree, { recursive: true });
    expect(seedPool(poolWith(".spec-cache"), worktree, "copied")).toBe(1);
    expect(fs.readFileSync(path.join(worktree, ".spec-cache", ENTRY), "utf8")).toBe("entry");
  });
});
