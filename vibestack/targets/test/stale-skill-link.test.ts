import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents stale skill link", () => {
  it("removes a per-skill link whose canonical skill no longer has a SKILL.md", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-stale-skill-"));
    fs.mkdirSync(path.join(project, ".agents/skills/old"), { recursive: true });
    fs.mkdirSync(path.join(project, ".agents/skills/mine"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills/mine/SKILL.md"), "# mine\n");
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    fs.symlinkSync(path.join(project, ".agents/skills/old"), path.join(project, ".claude/skills/old"), "dir");
    linkProjectAgents(project, () => {});
    expect(fs.lstatSync(path.join(project, ".claude/skills/old"), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.existsSync(path.join(project, ".claude/skills/mine/SKILL.md"))).toBe(true);
  });
});
