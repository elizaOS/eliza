import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expandWorkspacePattern } from "../../config.ts";

describe("expandWorkspacePattern", () => {
  it("expands ? and character-class segments, not only *", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-glob-"));
    for (const dir of ["crates/app1", "crates/app2", "crates/app12", "crates/bpp", "crates/dpp"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    expect(expandWorkspacePattern(root, "crates/app?").sort()).toEqual(["crates/app1", "crates/app2"]);
    expect(expandWorkspacePattern(root, "crates/[a-c]pp")).toEqual(["crates/bpp"]);
    expect(expandWorkspacePattern(root, "crates/[!a-c]pp")).toEqual(["crates/dpp"]);
    expect(expandWorkspacePattern(root, "crates/app*").sort()).toEqual(["crates/app1", "crates/app12", "crates/app2"]);
  });
});
