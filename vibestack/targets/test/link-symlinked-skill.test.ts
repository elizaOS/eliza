import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents symlinked skill", () => {
  it("links a canonical skill that is itself a symlink to a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-link-"));
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skill-"));
    fs.writeFileSync(path.join(real, "SKILL.md"), "# linked\n");
    const canonical = path.join(project, ".agents/skills");
    fs.mkdirSync(canonical, { recursive: true });
    fs.symlinkSync(real, path.join(canonical, "linked"), "dir");
    // An existing per-agent skills directory gets one link per skill.
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    linkProjectAgents(project, () => {});
    expect(fs.existsSync(path.join(project, ".claude/skills/linked/SKILL.md"))).toBe(true);
  });
});
