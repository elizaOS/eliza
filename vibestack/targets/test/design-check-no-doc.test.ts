import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTokenProject } from "../../design/project.ts";

describe("design token check", () => {
  it("checks a token project that has no design doc", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokens-"));
    copyFileSync(resolve(import.meta.dirname, "../../../packages/design-system/tokens.json"), join(dir, "tokens.json"));
    expect(checkTokenProject(dir)).toEqual([]);
  });
});
