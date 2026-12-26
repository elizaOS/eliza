import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks preserved paths", () => {
  it("warns instead of throwing when .agents is a file", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hooks-file-"));
    fs.writeFileSync(path.join(project, ".agents"), "not a directory\n");
    const warnings: string[] = [];
    expect(() => linkAgentHooks(project, (message) => warnings.push(message))).not.toThrow();
    expect(warnings.some((message) => message.includes("Preserved .agents/hooks.json"))).toBe(true);
  });
  it("warns instead of throwing when a hook file is a directory", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hooks-dir-"));
    fs.mkdirSync(path.join(project, ".agents/hooks.json"), { recursive: true });
    const warnings: string[] = [];
    expect(() => linkAgentHooks(project, (message) => warnings.push(message))).not.toThrow();
    expect(warnings.some((message) => message.includes("Preserved .agents/hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(project, ".codex/hooks.json"))).toBe(true);
  });
});
