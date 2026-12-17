import { afterEach, describe, expect, it } from "vitest";
import { hostedCiWorkspace } from "../../chromium.ts";

const KEYS = ["GITHUB_ACTIONS", "GITHUB_REPOSITORY", "GITHUB_WORKFLOW_REF", "GITHUB_WORKSPACE"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
afterEach(() => { for (const key of KEYS) saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]); });

describe("hosted CI workspace env padding", () => {
  it("reads the workspace past padding on the env values", () => {
    process.env.GITHUB_ACTIONS = " true ";
    process.env.GITHUB_WORKSPACE = " /tmp/ws ";
    process.env.GITHUB_REPOSITORY = " elizaOS/eliza ";
    process.env.GITHUB_WORKFLOW_REF = " elizaOS/eliza/.github/workflows/ci.yml@refs/heads/develop ";
    expect(hostedCiWorkspace()).toBe("/tmp/ws");
  });
  it("still refuses a workflow ref of another repository", () => {
    process.env.GITHUB_ACTIONS = "true";
    process.env.GITHUB_WORKSPACE = "/tmp/ws";
    process.env.GITHUB_REPOSITORY = "elizaOS/eliza";
    process.env.GITHUB_WORKFLOW_REF = "other/repo/.github/workflows/ci.yml@refs/heads/develop";
    expect(hostedCiWorkspace()).toBeUndefined();
  });
});
