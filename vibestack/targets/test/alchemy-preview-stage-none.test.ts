import { describe, expect, it } from "vitest";
import { resolveStage } from "../../alchemy.ts";

describe("explicit preview stage", () => {
  it("refuses a preview stage that names no pull request instead of reading it as a dev stage", () => {
    const env = { USER: "ana" };
    expect(() => resolveStage({ stage: "pr-0", env, cwd: "/tmp" })).toThrow('preview stage "pr-0" names no pull request');
    expect(() => resolveStage({ stage: "pr-99999999999999999999", env, cwd: "/tmp" })).toThrow("names no pull request");
    expect(resolveStage({ stage: "pr-12", env, cwd: "/tmp" })).toEqual({ kind: "preview", stage: "pr-12", pr: 12 });
  });
});
