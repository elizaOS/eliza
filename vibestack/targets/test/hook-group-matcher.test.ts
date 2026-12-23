import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks shared hook group", () => {
  it("keeps the project's matcher when its group also held Vibestack's guard", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hooks-"));
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(project, ".agents/claude-settings.json"), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [
        { type: "command", command: "user-hook" },
        { type: "command", command: "vibestack-hook old" },
      ] }] },
    }));
    linkAgentHooks(project, () => {});
    const settings = JSON.parse(fs.readFileSync(path.join(project, ".agents/claude-settings.json"), "utf8"));
    const groups = settings.hooks.PreToolUse;
    const user = groups.find((g: any) => g.hooks.some((h: any) => h.command === "user-hook"));
    expect(user.matcher).toBe("Bash");
    expect(user.hooks).toHaveLength(1);
    const ours = groups.find((g: any) => g.hooks.some((h: any) => String(h.command).includes("pre-tool")));
    expect(ours).not.toBe(user);
    expect(ours.matcher).toContain("Edit");
  });
});
