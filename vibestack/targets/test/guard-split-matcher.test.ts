import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { toolGuardStatus } from "../../skill-links.ts";

describe("toolGuardStatus split matcher", () => {
  it("counts guarded tools split across two PreToolUse entries as all guarded", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-guard-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    fs.mkdirSync(path.join(project, ".agents/skills"), { recursive: true });
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    const command = 'f="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/vibestack-hook"; [ -x "$f" ] && "$f" worktrees hook pre-tool || true';
    const entry = (matcher: string) => ({ matcher, hooks: [{ type: "command", command, timeout: 10 }] });
    fs.writeFileSync(path.join(project, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [
      entry("Edit|Write|MultiEdit|NotebookEdit|Create"),
      entry("Bash|Execute|Monitor|PowerShell"),
    ] } }));
    expect(toolGuardStatus(project)?.ok).toBe(true);
  });
});
