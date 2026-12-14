import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildPytestPythonPath } from "../../qa/runners.ts";

describe("buildPytestPythonPath empty segments", () => {
  it("drops empty segments from the inherited PYTHONPATH", () => {
    const owner = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-py-"));
    const existing = ["", "/opt/lib", "", owner, ""].join(path.delimiter);
    expect(buildPytestPythonPath(owner, existing)).toBe([owner, "/opt/lib"].join(path.delimiter));
  });
});
