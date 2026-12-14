import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertPathWithinRoot } from "../../qa/runners.ts";

describe("assertPathWithinRoot dotdot name", () => {
  it("admits ..foo inside the root and still refuses an escape", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qa-"));
    fs.mkdirSync(path.join(root, "..foo"));
    fs.writeFileSync(path.join(root, "..foo", "a.test.ts"), "");
    expect(assertPathWithinRoot(root, "..foo/a.test.ts")).toBe(fs.realpathSync(path.join(root, "..foo", "a.test.ts")));
    expect(() => assertPathWithinRoot(root, "../outside.test.ts")).toThrow();
  });
});
