import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents skills root file", () => {
  it("warns when .agents/skills is a regular file instead of linking nothing silently", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-skills-file-"));
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/skills"), "not a directory\n");
    const warnings: string[] = [];
    linkProjectAgents(project, (message) => warnings.push(message));
    expect(warnings.some((message) => message.includes(".agents/skills") && message.includes("Expected a skills directory"))).toBe(true);
    expect(fs.readFileSync(path.join(project, ".agents/skills"), "utf8")).toBe("not a directory\n");
  });
});
