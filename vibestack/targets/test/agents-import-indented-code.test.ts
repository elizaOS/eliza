import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { claudeMdReads } from "../../skill-links.ts";

const projectWith = (claude: string) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-import-"));
  fs.writeFileSync(path.join(project, "AGENTS.md"), "Agents.\n");
  fs.writeFileSync(path.join(project, "CLAUDE.md"), claude);
  return project;
};

describe("claudeMdReads indented code", () => {
  it("reads no AGENTS.md import from an indented code block", () => {
    expect(claudeMdReads(projectWith("Example:\n\n    @AGENTS.md\n"))).toBe("own");
    expect(claudeMdReads(projectWith("Example:\n\n\t@AGENTS.md\n"))).toBe("own");
  });

  it("still reads a plain import and an indented paragraph continuation", () => {
    expect(claudeMdReads(projectWith("@AGENTS.md\n"))).toBe("reads");
    expect(claudeMdReads(projectWith("See\n    @AGENTS.md\n"))).toBe("reads");
  });
});
