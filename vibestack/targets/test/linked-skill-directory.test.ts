import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents linked skill directories", () => {
  it("links a skill whose canonical entry is a symlink to a skill directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-linked-skill-"));
    fs.mkdirSync(path.join(project, ".agents/skills/real"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills/real/SKILL.md"), "# real\n");
    fs.mkdirSync(path.join(project, "shared/linked"), { recursive: true });
    fs.writeFileSync(path.join(project, "shared/linked/SKILL.md"), "# linked\n");
    fs.symlinkSync(path.join(project, "shared/linked"), path.join(project, ".agents/skills/linked"), "dir");
    fs.mkdirSync(path.join(project, ".claude/skills"), { recursive: true });
    linkProjectAgents(project);
    expect(fs.readdirSync(path.join(project, ".claude/skills")).sort()).toEqual(["linked", "real"]);
    expect(fs.readFileSync(path.join(project, ".claude/skills/linked/SKILL.md"), "utf8")).toBe("# linked\n");
  });
});
