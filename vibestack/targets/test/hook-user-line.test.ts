import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { unlinkWorktreeHook } from "../../skill-links.ts";

describe("withOurLines user line", () => {
  it("keeps a user hook line that merely mentions vibestack-hook", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hook-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    const script = path.join(project, ".git/hooks/post-checkout");
    fs.writeFileSync(script, "#!/bin/sh\n# vibestack-worktrees-hook\necho vibestack-hook is mine\n");
    unlinkWorktreeHook(project, () => {});
    expect(fs.readFileSync(script, "utf8")).toContain("echo vibestack-hook is mine");
  });
});
