import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { toolGuardStatus } from "../../skill-links.ts";

describe("toolGuardStatus matcher superset", () => {
  it("accepts a guard matcher that names every guarded tool, reordered and with extras", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-guard-matcher-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    fs.mkdirSync(path.join(project, ".agents/skills"), { recursive: true });
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    const matcher = "NotebookEdit|Edit|Write|MultiEdit|Create|Bash|Execute|Monitor|PowerShell|WebFetch";
    const command = 'f="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/vibestack-hook"; [ -x "$f" ] && "$f" worktrees hook pre-tool || true';
    fs.writeFileSync(path.join(project, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command }] }] } }));
    expect(toolGuardStatus(project)?.ok).toEqual(true);
  });
});
