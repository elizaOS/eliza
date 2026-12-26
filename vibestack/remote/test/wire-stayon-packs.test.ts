import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";
const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, envNames: ["CI"], envValues: { NODE_ENV: "test" } },
  job: "b".repeat(32), stayOn: null, packs: null,
};

const frame = (patch: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, ...(patch as object) } });
describe("wire start stayOn and packs", () => {
  it("keeps no box on by no command and grants no store the frame did not name", () => {
    expect(decodeToBox(frame({ stayOn: { argv: ["modal", "sandbox"], everyMs: 1000, idleMs: 1000 }, packs: { apiUrl: "https://cache.example", token: "t", mode: "r" } }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const patch of [
      { stayOn: { argv: [""], everyMs: 1000, idleMs: 1000 } }, { stayOn: { argv: ["  "], everyMs: 1000, idleMs: 1000 } },
      { packs: { apiUrl: "", token: "t", mode: "r" } }, { packs: { apiUrl: "  ", token: "t", mode: "r" } },
      { packs: { apiUrl: "https://cache.example", token: "", mode: "rw" } },
    ]) expect(() => decodeToBox(frame(patch))).toThrow(/unexpected frame/);
  });
});
