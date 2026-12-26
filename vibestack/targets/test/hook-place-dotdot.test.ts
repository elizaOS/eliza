import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { unlinkWorktreeHook } from "../../skill-links.ts";

describe("hookPlace inside", () => {
  it("treats a hooks directory named ..foo inside .git as inside", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hooks-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["config", "core.hooksPath", ".git/..foo"], { cwd: project });
    const hooks = path.join(project, ".git/..foo");
    fs.mkdirSync(hooks, { recursive: true });
    const script = path.join(hooks, "post-checkout");
    fs.writeFileSync(script, "#!/bin/sh\n# vibestack-worktrees-hook\n");
    unlinkWorktreeHook(project, () => {});
    expect(fs.existsSync(script)).toBe(false);
  });
});
