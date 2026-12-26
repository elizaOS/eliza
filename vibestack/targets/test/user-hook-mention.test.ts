import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks user hook mention", () => {
  it("keeps a user SessionStart hook that merely mentions vibestack-hook", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-userhook-"));
    execFileSync("git", ["init", "-q"], { cwd: project });
    fs.mkdirSync(path.join(project, ".codex"), { recursive: true });
    const file = path.join(project, ".codex/hooks.json");
    fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [
      { hooks: [{ type: "command", command: "echo vibestack-hook is mine" }] },
    ] } }));
    linkAgentHooks(project, () => {});
    expect(fs.readFileSync(file, "utf8")).toContain("echo vibestack-hook is mine");
  });
});
