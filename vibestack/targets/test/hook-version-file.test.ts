import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { unlinkWorktreeHook } from "../../skill-links.ts";

describe("editAgentHooks version-only file", () => {
  it("keeps a non-Cursor hook file that only holds the project's version after removing Vibestack's entry", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hooks-"));
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    const file = path.join(project, ".agents/hooks.json");
    fs.writeFileSync(file, JSON.stringify({
      version: 3,
      "vibestack-worktrees": { SessionStart: [{ type: "command", command: "vibestack-hook old" }] },
    }));
    unlinkWorktreeHook(project, () => {});
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ version: 3 });
  });
});
