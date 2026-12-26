import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { harvest } from "../warm.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-written-format-")); dirs.push(dir); return dir; };

describe("harvest", () => {
  it("learns the format a directory writes past its three newest unreadable entries", async () => {
    const worktree = temp();
    const pool = temp();
    const cache = path.join(worktree, ".spec-cache");
    fs.mkdirSync(cache, { recursive: true });
    const now = Date.now();
    const name = (n: number) => `prove-${String(n).padStart(24, "0")}.json.zst`;
    const why = `${JSON.stringify({ stage: "prove", subject: "s", at: new Date(now).toISOString(), parts: { code: "c" } })}\n{"ok":true}`;
    fs.writeFileSync(path.join(cache, name(1)), zstdCompressSync(why));
    for (const n of [2, 3, 4]) fs.writeFileSync(path.join(cache, name(n)), Buffer.from("not an entry"));
    for (const n of [1, 2, 3, 4]) {
      const at = new Date(now - (5 - n) * 60_000);
      fs.utimesSync(path.join(cache, name(n)), at, at);
    }
    const ledger = path.join(pool, "ledger.json");
    const paths = { store: "", pool, ledger, cache: "", storeLock: "" };
    expect(await harvest(paths, worktree, "linked", "rw", now)).toBe(4);
    expect(JSON.parse(fs.readFileSync(ledger, "utf8")).reads).toEqual({ ".spec-cache": "keyed" });
  });
});
