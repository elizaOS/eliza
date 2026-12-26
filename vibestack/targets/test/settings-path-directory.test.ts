import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents settings path directory", () => {
  it("does not link .claude/settings.json to a claude-settings.json that is a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-settings-dir-"));
    fs.mkdirSync(path.join(project, ".agents/skills/mine"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills/mine/SKILL.md"), "# mine\n");
    fs.mkdirSync(path.join(project, ".agents/claude-settings.json"), { recursive: true });
    const linked = linkProjectAgents(project, () => {});
    expect(linked).not.toContain(".claude/settings.json");
    expect(fs.lstatSync(path.join(project, ".claude/settings.json"), { throwIfNoEntry: false })).toBeUndefined();
  });
});
