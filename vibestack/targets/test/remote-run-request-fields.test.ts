import { describe, expect, it } from "vitest";
import { decodeToBox } from "../../remote/wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" }, needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 } },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (value: unknown) => JSON.stringify({ n: 1, t: "start", run: value });

describe("decodeToBox start", () => {
  it("starts no run from a request whose fields are not what they claim", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const bad of [
      { ...run, env: { CI: 1 } }, { ...run, head: "junk" }, { ...run, delivered: {} },
      { ...run, script: 42 }, { ...run, origin: 42 }, { ...run, agent: "" },
      { ...run, worktree: "relative/repo" }, { ...run, home: "relative" },
    ]) expect(() => decodeToBox(frame(bad))).toThrow(/unexpected frame/);
  });
});
