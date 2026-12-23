import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents skills root symlink", () => {
  it("links agent skills when .agents/skills is a symlink to a shared skills directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skills-root-link-"));
    fs.mkdirSync(path.join(project, "shared/my-skill"), { recursive: true });
    fs.writeFileSync(path.join(project, "shared/my-skill/SKILL.md"), "# my skill\n");
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    fs.symlinkSync(path.join(project, "shared"), path.join(project, ".agents/skills"), "dir");
    const warnings: string[] = [];
    linkProjectAgents(project, (message) => warnings.push(message));
    expect(fs.existsSync(path.join(project, ".claude/skills/my-skill/SKILL.md"))).toBe(true);
  });
});
