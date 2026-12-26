import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expandWorkspacePattern } from "../../config.ts";

describe("expandWorkspacePattern globstar", () => {
  it("spans zero or more directories", () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), "vibestack-globstar-"));
    for (const dir of ["crates/app", "crates/group/nested", "crates/.hidden", "crates/target/debug"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    expect(expandWorkspacePattern(root, "crates/**").sort()).toEqual(["crates/app", "crates/group", "crates/group/nested"]);
    expect(expandWorkspacePattern(root, "crates/**/nested")).toEqual(["crates/group/nested"]);
    expect(expandWorkspacePattern(root, "crates/*/nested")).toEqual(["crates/group/nested"]);
  });
});
