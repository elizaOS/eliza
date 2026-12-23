import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks empty hook file", () => {
  it("installs hooks into an empty or whitespace-only hook file instead of preserving it forever", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-empty-hooks-"));
    fs.mkdirSync(path.join(project, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(project, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(project, ".codex/hooks.json"), "");
    fs.writeFileSync(path.join(project, ".cursor/hooks.json"), "  \n");
    const warnings: string[] = [];
    linkAgentHooks(project, (message) => warnings.push(message));
    const codex = JSON.parse(fs.readFileSync(path.join(project, ".codex/hooks.json"), "utf8"));
    expect(codex.hooks.SessionStart).toHaveLength(1);
    const cursor = JSON.parse(fs.readFileSync(path.join(project, ".cursor/hooks.json"), "utf8"));
    expect(cursor.version).toBe(1);
    expect(cursor.hooks.sessionStart).toHaveLength(1);
    expect(warnings.filter((message) => message.includes("hooks.json"))).toEqual([]);
  });
});
