import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";
const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, watch: false, local: false },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (needs: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, needs } });
describe("wire start needs watch", () => {
  it("starts no run whose lifetime is not the one its watch flag names", () => {
    expect(decodeToBox(frame(run.needs))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ ...run.needs, watch: true, local: true, lifetime: { kind: "service", orphanMs: 1000 } }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, local: "no" }, { ...run.needs, local: undefined },
      { ...run.needs, watch: true }, { ...run.needs, lifetime: { kind: "service", orphanMs: 1000 } },
      { ...run.needs, watch: "yes", lifetime: { kind: "service", orphanMs: 1000 } },
    ]) expect(() => decodeToBox(frame(needs))).toThrow(/unexpected frame/);
  });
});
