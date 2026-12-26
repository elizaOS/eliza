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
describe("wire start agent worktree home", () => {
  it("starts no run whose agent, worktree or home is no place it can name", () => {
    expect(decodeToBox(frame({}))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ agent: "f".repeat(64), worktree: "/", home: "/" }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const patch of [{ agent: "" }, { agent: 42 }, { agent: undefined }, { worktree: "repo" }, { worktree: 42 }, { worktree: undefined }, { home: "u" }, { home: "" }, { home: null }]) expect(() => decodeToBox(frame(patch))).toThrow(/unexpected frame/);
  });
});
