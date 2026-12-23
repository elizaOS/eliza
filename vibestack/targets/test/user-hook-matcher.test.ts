import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks shared PreToolUse group", () => {
  it("keeps a user hook's matcher when Vibestack's guard shared its group", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-matcher-"));
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    const command = 'f="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/vibestack-hook"; [ -x "$f" ] && "$f" worktrees hook pre-tool || true';
    const file = path.join(project, ".agents/claude-settings.json");
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [
      { matcher: "Edit", hooks: [{ type: "command", command, timeout: 10 }, { type: "command", command: "my-linter" }] },
    ] } }));
    linkAgentHooks(project, () => {});
    const groups = JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse;
    const user = groups.find((g: { hooks: { command: string }[] }) => g.hooks.some((h) => h.command === "my-linter"));
    expect(user.matcher).toBe("Edit");
    expect(user.hooks).toHaveLength(1);
    expect(groups.some((g: { matcher?: string }) => g.matcher?.includes("PowerShell"))).toBe(true);
  });
});
