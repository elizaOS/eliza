import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { projectClaudeSettings, type PackageAssets } from "../../skill-links.ts";

const settingsFor = (content: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-settings-"));
  const claudeSettings = path.join(dir, "claude-settings.json");
  fs.writeFileSync(claudeSettings, content);
  return JSON.parse(projectClaudeSettings({ claudeSettings } as PackageAssets));
};

describe("projectClaudeSettings malformed bundled settings", () => {
  it("does not throw when permissions are missing, keeping hooks", () => {
    expect(settingsFor('{"hooks":{"x":1}}')).toEqual({ permissions: { deny: [] }, hooks: { x: 1 } });
  });
  it("does not throw when the settings are null or deny is not a list", () => {
    expect(settingsFor("null")).toEqual({ permissions: { deny: [] } });
    expect(settingsFor('{"permissions":{"deny":"Bash","ask":[]}}')).toEqual({ permissions: { deny: [], ask: [] } });
  });
  it("drops non-string deny rules and Vibestack's own rules, keeping the rest", () => {
    expect(settingsFor('{"permissions":{"deny":[123,"Read(/vibestack/x)","Read(ok)"],"ask":[]}}'))
      .toEqual({ permissions: { deny: ["Read(ok)"], ask: [] } });
  });
});
