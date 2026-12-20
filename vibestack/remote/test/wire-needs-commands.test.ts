import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: {
    lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 },
    setup: ["pnpm install"], setupInputs: ["pnpm-lock.yaml"], provision: [], provisionInputs: ["**/vibestack/doctor.ts"], start: [],
  },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (needs: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, needs } });

describe("wire start needs commands", () => {
  it("prepares a box by no command list the frame did not send", () => {
    expect(decodeToBox(frame(run.needs))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, setup: "pnpm install" }, { ...run.needs, setup: [""] }, { ...run.needs, setupInputs: "pnpm-lock.yaml" },
      { ...run.needs, provision: "apt-get update" }, { ...run.needs, provision: [7] },
      { ...run.needs, provisionInputs: null }, { ...run.needs, start: "docker compose up" }, { ...run.needs, start: [null] },
    ]) {
      expect(() => decodeToBox(frame(needs))).toThrow(/unexpected frame/);
    }
  });
});
