import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tryLock } from "../../memory.ts";

describe("tryLock holder", () => {
  it("does not read a live pid out of a corrupt holder file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-lock-"));
    const lock = path.join(dir, "lock");
    fs.writeFileSync(lock, `${process.pid}\n`);
    expect(tryLock(lock)).toBe(process.pid);
    fs.writeFileSync(lock, `${process.pid}abc\n`);
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lock, old, old);
    const release = tryLock(lock);
    expect(typeof release).toBe("function");
    if (typeof release === "function") release();
  });
});
