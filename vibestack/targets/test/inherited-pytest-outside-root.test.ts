import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inheritedPytestFiles } from "../stamps.ts";

describe("inheritedPytestFiles", () => {
  it("climbs only inside the project", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pytest-inherit-"));
    try {
      const root = path.join(base, "project");
      const outside = path.join(base, "elsewhere", "owner");
      fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(base, "conftest.py"), "");
      fs.writeFileSync(path.join(root, "conftest.py"), "");
      expect(inheritedPytestFiles(root, path.join(root, "pkg"))).toEqual([path.join(root, "conftest.py")]);
      expect(inheritedPytestFiles(root, outside)).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
