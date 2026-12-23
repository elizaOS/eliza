import { describe, expect, it } from "@effect/vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandWorkspacePattern } from "../../config.ts";

describe("expandWorkspacePattern dot segments", () => {
  it("returns the canonical member dir for a pattern with a dot segment", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-expand-"));
    try {
      fs.mkdirSync(path.join(root, "crates", "foo"), { recursive: true });
      expect(expandWorkspacePattern(root, "crates/./foo")).toEqual(["crates/foo"]);
      expect(expandWorkspacePattern(root, "crates/foo/.")).toEqual(["crates/foo"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
