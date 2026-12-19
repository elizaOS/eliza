import { describe, expect, it } from "vitest";
import { formatUpgradeResult, type UpgradeResult } from "../../upgrade.ts";

const base: UpgradeResult = { toVersion: "1.0.0", dryRun: false, bumped: [], added: [], updated: [], removed: [], conflicts: [], pinned: [], linked: [] };

describe("formatUpgradeResult linked", () => {
  it("says up to date when nothing happened", () => {
    expect(formatUpgradeResult(base)).toContain("everything is already up to date");
  });
  it("does not say up to date when only links were made", () => {
    const out = formatUpgradeResult({ ...base, linked: [".agents/skills"] });
    expect(out).toContain("linked (1)");
    expect(out).not.toContain("everything is already up to date");
  });
});
