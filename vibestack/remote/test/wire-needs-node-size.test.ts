import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, node: "26.13.1", setupMemoryBytes: 6442450944, cpus: 4 },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (needs: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, needs } });

describe("wire start needs node and size", () => {
  it("starts no run whose needs name no exact node or no size", () => {
    expect(decodeToBox(frame(run.needs))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, node: "26" }, { ...run.needs, node: "v26.13.1" }, { ...run.needs, node: 26 },
      { ...run.needs, setupMemoryBytes: "6GB" }, { ...run.needs, setupMemoryBytes: 0 }, { ...run.needs, setupMemoryBytes: -1 },
      { ...run.needs, cpus: "4" }, { ...run.needs, cpus: 0 }, { ...run.needs, cpus: 513 },
    ]) {
      expect(() => decodeToBox(frame(needs))).toThrow(/unexpected frame/);
    }
  });
});
