import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expandWorkspacePattern } from "../../config.ts";

describe("expandWorkspacePattern", () => {
  it("includes a symlinked workspace member under a wildcard", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-"));
    try {
      fs.mkdirSync(path.join(root, "packages", "real"), { recursive: true });
      fs.symlinkSync(path.join(root, "packages", "real"), path.join(root, "packages", "link"), "dir");
      expect(expandWorkspacePattern(root, "packages/*").sort()).toEqual(["packages/link", "packages/real"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
