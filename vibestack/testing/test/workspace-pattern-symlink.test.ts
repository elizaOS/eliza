import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { expandWorkspacePattern } from "../../config.ts";

test("a wildcard workspace pattern reaches a symlinked member directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-workspace-"));
  try {
    fs.mkdirSync(path.join(root, "crates", "real"), { recursive: true });
    fs.symlinkSync(path.join(root, "crates", "real"), path.join(root, "crates", "link"));
    expect(expandWorkspacePattern(root, "crates/link")).toEqual(["crates/link"]);
    expect(expandWorkspacePattern(root, "crates/*").sort()).toEqual(["crates/link", "crates/real"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
