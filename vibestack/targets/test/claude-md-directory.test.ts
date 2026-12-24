import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { claudeMdReads } from "../../skill-links.ts";

describe("claudeMdReads with a CLAUDE.md directory", () => {
  it("reports absent, not the project's own file, when CLAUDE.md is a directory", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-claudedir-"));
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# agents\n");
    fs.mkdirSync(path.join(dir, "CLAUDE.md"));
    expect(claudeMdReads(dir)).toBe("absent");
  });
});
