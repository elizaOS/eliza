import { describe, expect, it } from "vitest";
import { parseUpgradeArgs } from "../../commands.ts";

describe("parseUpgradeArgs", () => {
  it("takes no flag as the value of another", () => {
    expect(() => parseUpgradeArgs(["--from", "--dry-run"])).toThrow(/--from requires a path/);
    expect(parseUpgradeArgs(["--from", "some/path", "--dry-run"])).toMatchObject({ from: "some/path", dryRun: true });
    expect(parseUpgradeArgs(["--from=--odd-name"]).from).toBe("--odd-name");
  });
});
