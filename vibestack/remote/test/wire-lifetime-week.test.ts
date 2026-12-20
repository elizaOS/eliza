import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";
const sha = "a".repeat(40);
const WEEK = 7 * 24 * 60 * 60 * 1000;
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: WEEK, stallMs: WEEK } },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (lifetime: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, needs: { lifetime } } });
describe("wire start lifetime week", () => {
  it("keeps no job alive past the week its lifetime may name", () => {
    expect(decodeToBox(frame(run.needs.lifetime))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ kind: "service", orphanMs: WEEK }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const lifetime of [
      { kind: "result", ceilingMs: WEEK + 1, stallMs: 1000 },
      { kind: "result", ceilingMs: 1000, stallMs: WEEK + 1 },
      { kind: "service", orphanMs: WEEK + 1 },
      { kind: "result", ceilingMs: 1e15, stallMs: 1e15 },
    ]) expect(() => decodeToBox(frame(lifetime))).toThrow(/unexpected frame/);
  });
});
