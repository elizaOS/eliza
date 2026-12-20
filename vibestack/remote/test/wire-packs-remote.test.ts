import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, memoryBytes: 6442450944, reserveBytes: 2147483648, watch: false },
  job: "b".repeat(32), stayOn: null, packs: { apiUrl: "https://cache.example", token: "box-token", mode: "rw" },
};
const frame = (value: unknown) => JSON.stringify({ n: 1, t: "start", run: value });

describe("wire start packs", () => {
  it("shares no spec results with a cache it cannot name or sign to", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ ...run, packs: { ...run.packs, slug: "spec" } }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const packs of [
      { ...run.packs, apiUrl: "" }, { ...run.packs, token: "" },
      { ...run.packs, slug: "" }, { ...run.packs, slug: 42 }, { ...run.packs, slug: null },
    ]) expect(() => decodeToBox(frame({ ...run, packs }))).toThrow(/unexpected frame/);
  });
});
