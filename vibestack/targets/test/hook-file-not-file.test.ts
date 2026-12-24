import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks hook path that is not a file", () => {
  it("preserves a hook directory and still sets the other hosts' hooks", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hook-dir-"));
    fs.mkdirSync(path.join(project, ".codex/hooks.json"), { recursive: true });
    const warns: string[] = [];
    const changed = linkAgentHooks(project, (message) => warns.push(message));
    expect(warns).toContain("Preserved .codex/hooks.json. Expected a JSON file, so its worktree hook is not set.");
    expect(changed).not.toContain(".codex/hooks.json");
    expect(changed).toContain(".cursor/hooks.json");
    expect(fs.lstatSync(path.join(project, ".codex/hooks.json")).isDirectory()).toEqual(true);
  });
});
