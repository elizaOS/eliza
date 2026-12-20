import { describe, expect, it } from "vitest";
import { parseRemoteProject } from "../project.ts";

describe("parseRemoteProject blank strings", () => {
  it("rejects a blank entry instead of letting it replace a default list", () => {
    expect(() => parseRemoteProject({ setup: ["   "] }, "vibestack.json: remote", "strict")).toThrow(/setup/);
    expect(() => parseRemoteProject({ include: [" "] }, "vibestack.json: remote", "strict")).toThrow(/include/);
    expect(() => parseRemoteProject({ start: ["\t"] }, "vibestack.json: remote", "strict")).toThrow(/start/);
  });

  it("keeps entries that name something", () => {
    expect(parseRemoteProject({ setup: ["pnpm install"] }, "vibestack.json: remote", "strict").setup).toEqual(["pnpm install"]);
  });
});
