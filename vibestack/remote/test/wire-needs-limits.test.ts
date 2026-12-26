import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, memoryBytes: 6442450944, reserveBytes: 2147483648, watch: false },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (value: unknown) => JSON.stringify({ n: 1, t: "start", run: value });

describe("wire start needs", () => {
  it("admits no run under a memory limit that is not a size", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, memoryBytes: 0 }, { ...run.needs, memoryBytes: -1 },
      { ...run.needs, memoryBytes: "6" }, { ...run.needs, reserveBytes: null },
      { ...run.needs, watch: "yes" },
    ]) expect(() => decodeToBox(frame({ ...run, needs }))).toThrow(/unexpected frame/);
  });
});
