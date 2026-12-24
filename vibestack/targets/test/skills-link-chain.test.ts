import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents chained skills link", () => {
  it("accepts an agent skills link that reaches .agents/skills through another link", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skills-chain-"));
    fs.mkdirSync(path.join(project, ".agents/skills/mine"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills/mine/SKILL.md"), "# mine\n");
    fs.symlinkSync(path.join(project, ".agents/skills"), path.join(project, "shared-skills"), "dir");
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    fs.symlinkSync(path.join(project, "shared-skills"), path.join(project, ".claude/skills"), "dir");
    const warnings: string[] = [];
    linkProjectAgents(project, (message) => warnings.push(message));
    expect(warnings.filter((message) => message.includes(".claude/skills"))).toEqual([]);
    expect(fs.existsSync(path.join(project, ".claude/skills/mine/SKILL.md"))).toBe(true);
  });
});
