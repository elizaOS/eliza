import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { linkAgentHooks } from "../../skill-links.ts";

describe("linkAgentHooks settings with a byte-order mark", () => {
  it("installs hooks into a BOM-prefixed claude-settings.json instead of preserving it untouched", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-bom-"));
    fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
    const file = path.join(project, ".agents/claude-settings.json");
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ permissions: { deny: [] } }));
    const warnings: string[] = [];
    linkAgentHooks(project, (message) => warnings.push(message));
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(json.hooks.SessionStart).toHaveLength(1);
    expect(json.permissions).toEqual({ deny: [] });
    expect(warnings.join(" ")).not.toContain("claude-settings.json");
  });
});
