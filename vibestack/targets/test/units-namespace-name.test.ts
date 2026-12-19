import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { namespace } from "../../units.ts";
describe("namespace", () => {
  it("reads a package name past its padding, and falls back for a blank one", () => {
    expect(namespace(".", "  @scope/pkg  ")).toBe("@scope/pkg");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-ns-"));
    fs.mkdirSync(path.join(dir, ".git"));
    expect(namespace(dir, "   ")).toBe(".");
    expect(namespace(dir, undefined)).toBe(".");
  });
});
