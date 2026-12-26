import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dirsUnder } from "../../remote/depot.ts";

describe("dirsUnder depth", () => {
  it("walks no deeper than it is told", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dirs-under-"));
    try {
      fs.mkdirSync(path.join(root, "a", "b", "c"), { recursive: true });
      expect(dirsUnder(root, 0)).toEqual([""]);
      expect(dirsUnder(root, -1)).toEqual([""]);
      expect(dirsUnder(root, 1)).toEqual(["", "a"]);
      expect(dirsUnder(root, 2)).toEqual(["", "a", "a/b"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
