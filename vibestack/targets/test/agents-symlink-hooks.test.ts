import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks .agents symlink", () => {
  it("writes no hook file through an .agents link to a shared directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-agents-link-"));
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-agents-shared-"));
    fs.symlinkSync(shared, path.join(project, ".agents"), "dir");
    const changed = linkAgentHooks(project, () => {});
    expect(fs.readdirSync(shared)).toEqual([]);
    expect(changed).not.toContain(".agents/claude-settings.json");
    expect(changed).not.toContain(".agents/hooks.json");
    expect(fs.existsSync(path.join(project, ".codex/hooks.json"))).toBe(true);
  });
});
