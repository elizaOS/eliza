import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";
const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 } },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (patch: Record<string, unknown>) => JSON.stringify({ n: 1, t: "start", run: { ...run, ...patch } });
describe("wire start head delivered", () => {
  it("starts no run whose head or delivered state is no commit it can name", () => {
    expect(decodeToBox(frame({}))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ head: sha, delivered: "c".repeat(64) }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const patch of [
      { head: "HEAD" }, { head: 123 }, { head: undefined }, { head: "A".repeat(40) },
      { delivered: "refs/heads/main" }, { delivered: true }, { delivered: undefined }, { delivered: "a".repeat(39) },
    ]) expect(() => decodeToBox(frame(patch))).toThrow(/unexpected frame/);
  });
});
