import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents CLAUDE.md directory", () => {
  it("warns instead of silently leaving a CLAUDE.md that is a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-claude-dir-"));
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# agents\n");
    fs.mkdirSync(path.join(project, "CLAUDE.md"));
    const warnings: string[] = [];
    const linked = linkProjectAgents(project, (message) => warnings.push(message));
    expect(linked).not.toContain("CLAUDE.md");
    expect(warnings.some((message) => message.includes("CLAUDE.md"))).toBe(true);
    expect(fs.lstatSync(path.join(project, "CLAUDE.md")).isDirectory()).toBe(true);
  });
});
