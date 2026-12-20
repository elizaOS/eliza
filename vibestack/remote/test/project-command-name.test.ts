import { describe, expect, it } from "vitest";
import { parseRemoteProject } from "../project.ts";

describe("parseRemoteProject command names", () => {
  it("rejects a padded or blank override name no lookup can match", () => {
    for (const name of [" dev ", " * ", "", "  "]) {
      expect(() => parseRemoteProject({ commands: { [name]: { memoryGb: 8 } } }, "vibestack.json: remote", "strict")).toThrow(/commands/);
    }
  });

  it("keeps exact script and wildcard names", () => {
    const parsed = parseRemoteProject({ commands: { "*": { cpus: 2 }, dev: { memoryGb: 8 } } }, "vibestack.json: remote", "strict");
    expect(parsed.commands).toEqual({ "*": { cpus: 2 }, dev: { memoryGb: 8 } });
  });
});
