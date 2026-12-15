import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyLocalImports } from "../../compare.ts";

describe("compare local imports", () => {
  it("copies an import under a directory named with leading dots", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "compare-import-"));
    const src = path.join(root, "src");
    const dest = path.join(root, "dest");
    fs.mkdirSync(path.join(src, "..shared"), { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(src, "..shared", "note.md"), "note");
    copyLocalImports('import x from "..shared/note"', src, dest);
    expect(fs.readFileSync(path.join(dest, "..shared", "note.md"), "utf8")).toBe("note");
  });
});
