import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { depotPaths } from "../depot.ts";
import { harvest } from "../warm.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("harvest into a copied pool", () => {
  it("replaces a same-size entry the worktree made again, without calling it fresh", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-warm-"));
    dirs.push(root);
    const worktree = path.join(root, "worktree");
    const paths = depotPaths({ root: path.join(root, "depot"), store: "copied" }, "repo");
    const name = "prove-0123456789abcdef01234567.json.gz";
    fs.mkdirSync(path.join(worktree, ".spec-cache"), { recursive: true });
    fs.mkdirSync(path.join(paths.pool, ".spec-cache"), { recursive: true });
    const held = path.join(paths.pool, ".spec-cache", name);
    const mine = path.join(worktree, ".spec-cache", name);
    fs.writeFileSync(held, "bbbb");
    fs.writeFileSync(mine, "aaaa");
    const now = Date.now();
    fs.utimesSync(held, new Date(now - 60_000), new Date(now - 60_000));
    fs.utimesSync(mine, new Date(now), new Date(now));
    expect(await harvest(paths, worktree, "copied", null, now)).toBe(0);
    expect(fs.readFileSync(held, "utf8")).toBe("aaaa");
  });
});
