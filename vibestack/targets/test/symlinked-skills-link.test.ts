import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents symlinked skills", () => {
  it("links agents when .agents/skills is a symlink to a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-canon-link-"));
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-real-skills-"));
    fs.mkdirSync(path.join(real, "foo"), { recursive: true });
    fs.writeFileSync(path.join(real, "foo/SKILL.md"), "# foo\n");
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    fs.symlinkSync(real, path.join(project, ".agents/skills"), "dir");
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# agents\n");
    linkProjectAgents(project);
    expect(fs.existsSync(path.join(project, ".claude/skills/foo/SKILL.md"))).toEqual(true);
  });

  it("links a skill that is itself a symlink into a real destination directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skill-link-"));
    const realSkill = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-real-skill-"));
    fs.writeFileSync(path.join(realSkill, "SKILL.md"), "# bar\n");
    fs.mkdirSync(path.join(project, ".agents/skills"), { recursive: true });
    fs.symlinkSync(realSkill, path.join(project, ".agents/skills/bar"), "dir");
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# agents\n");
    linkProjectAgents(project);
    expect(fs.existsSync(path.join(project, ".claude/skills/bar/SKILL.md"))).toEqual(true);
  });
});
