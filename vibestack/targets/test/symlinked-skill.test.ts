import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents symlinked skill", () => {
  it("links a skill that is itself a symlink into an existing agent skills directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-symlinked-skill-"));
    fs.mkdirSync(path.join(project, "elsewhere/linked-skill"), { recursive: true });
    fs.writeFileSync(path.join(project, "elsewhere/linked-skill/SKILL.md"), "# linked skill\n");
    fs.mkdirSync(path.join(project, ".agents/skills"), { recursive: true });
    fs.symlinkSync(path.join(project, "elsewhere/linked-skill"), path.join(project, ".agents/skills/linked-skill"), "dir");
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    const warnings: string[] = [];
    linkProjectAgents(project, (message) => warnings.push(message));
    expect(fs.existsSync(path.join(project, ".claude/skills/linked-skill/SKILL.md"))).toBe(true);
  });
});
