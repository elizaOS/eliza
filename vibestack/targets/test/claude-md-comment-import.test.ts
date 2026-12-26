import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { claudeMdReads } from "../../skill-links.ts";

describe("claudeMdReads HTML comment import", () => {
  it("reads no AGENTS.md import from an HTML comment, and a real one beside a comment", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-comment-import-"));
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# Agents\n");
    fs.writeFileSync(path.join(project, "CLAUDE.md"), "<!-- example: @AGENTS.md -->\n# Mine\n");
    expect(claudeMdReads(project)).toEqual("own");
    fs.writeFileSync(path.join(project, "CLAUDE.md"), "<!-- note -->\n@AGENTS.md\n");
    expect(claudeMdReads(project)).toEqual("reads");
  });
});
