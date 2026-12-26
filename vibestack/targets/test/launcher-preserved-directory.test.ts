import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkProjectAgents } from "../../skill-links.ts";

describe("linkProjectAgents launcher path that is not a file", () => {
  it("preserves a directory at the launcher path instead of crashing", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-launcher-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    fs.mkdirSync(path.join(project, ".git/vibestack-hook"), { recursive: true });
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# agents\n");
    const warnings: string[] = [];
    const linked = linkProjectAgents(project, (message) => warnings.push(message));
    expect(linked).toContain("CLAUDE.md");
    expect(fs.lstatSync(path.join(project, ".git/vibestack-hook")).isDirectory()).toBe(true);
    expect(warnings.some((message) => message.includes("Preserved") && message.includes("vibestack-hook"))).toBe(true);
  });
});
