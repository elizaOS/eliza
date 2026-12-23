import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks hook path that is not a file", () => {
  it("preserves a hook path that is a directory and still sets the other hosts' hooks", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-hook-dir-"));
    fs.mkdirSync(path.join(project, ".codex/hooks.json"), { recursive: true });
    const warnings: string[] = [];
    expect(() => linkAgentHooks(project, (message) => warnings.push(message))).not.toThrow();
    expect(fs.lstatSync(path.join(project, ".codex/hooks.json")).isDirectory()).toBe(true);
    expect(warnings.some((message) => message.includes(".codex/hooks.json"))).toBe(true);
    const cursor = JSON.parse(fs.readFileSync(path.join(project, ".cursor/hooks.json"), "utf8"));
    expect(cursor.hooks.sessionStart).toHaveLength(1);
  });
});
