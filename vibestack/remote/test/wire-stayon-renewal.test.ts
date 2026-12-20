import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, memoryBytes: 6442450944, reserveBytes: 2147483648, watch: false },
  job: "b".repeat(32), stayOn: { argv: ["boat", "extend", "box", "--ttl", "1800"], everyMs: 600_000, idleMs: 1_800_000 }, packs: null,
};
const frame = (value: unknown) => JSON.stringify({ n: 1, t: "start", run: value });

describe("wire start stayOn", () => {
  it("renews no box only after the time it was kept on for has run out", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const stayOn of [
      { ...run.stayOn, everyMs: 1_800_000 }, { ...run.stayOn, everyMs: 3_600_000 },
      { ...run.stayOn, argv: ["", "extend"] }, { ...run.stayOn, argv: [] },
    ]) expect(() => decodeToBox(frame({ ...run, stayOn }))).toThrow(/unexpected frame/);
  });
});
