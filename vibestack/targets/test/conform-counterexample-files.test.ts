import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { savedCounterexampleFiles } from "../../conform-worker.ts";

describe("saved counterexamples", () => {
  it("replays only files, not a directory that ends in .json", () => {
    const dir = mkdtempSync(join(tmpdir(), "counterexamples-"));
    writeFileSync(join(dir, "b.json"), "{}");
    writeFileSync(join(dir, "a.json"), "{}");
    mkdirSync(join(dir, "stray.json"));
    writeFileSync(join(dir, "notes.txt"), "");
    expect(savedCounterexampleFiles(dir)).toEqual(["a.json", "b.json"]);
    expect(savedCounterexampleFiles(join(dir, "missing"))).toEqual([]);
  });
});
