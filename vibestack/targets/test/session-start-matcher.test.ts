import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks SessionStart group scoped by a matcher", () => {
  it("drops the matcher from a group holding only Vibestack's hook", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-matcher-"));
    fs.mkdirSync(path.join(project, ".codex"), { recursive: true });
    const command = 'f="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/vibestack-hook"; [ -x "$f" ] && "$f" worktrees hook session-start --host codex || true';
    fs.writeFileSync(path.join(project, ".codex/hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command, timeout: 30 }] }] } }));
    const changed = linkAgentHooks(project, () => {});
    const parsed = JSON.parse(fs.readFileSync(path.join(project, ".codex/hooks.json"), "utf8"));
    expect(changed).toContain(".codex/hooks.json");
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.SessionStart[0].matcher).toEqual(undefined);
  });
});
