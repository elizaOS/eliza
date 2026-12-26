import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents dangling claude-settings.json", () => {
  it("warns instead of silently skipping a claude-settings.json that links to nothing", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-settings-dangle-"));
    fs.mkdirSync(path.join(project, ".agents/skills/mine"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills/mine/SKILL.md"), "# mine\n");
    fs.symlinkSync("no-such-settings.json", path.join(project, ".agents/claude-settings.json"));
    const warnings: string[] = [];
    const linked = linkProjectAgents(project, (message) => warnings.push(message));
    expect(linked).not.toContain(".claude/settings.json");
    expect(warnings.some((message) => message.includes("claude-settings.json"))).toBe(true);
    expect(fs.lstatSync(path.join(project, ".agents/claude-settings.json")).isSymbolicLink()).toBe(true);
  });
});
