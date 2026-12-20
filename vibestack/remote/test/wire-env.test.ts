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
const frame = (env: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, env } });
describe("wire start env", () => {
  it("starts no run whose environment values are not the text it will inherit", () => {
    expect(decodeToBox(frame({}))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ CI: "1", EMPTY: "" }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const env of [
      { CI: 1 }, { CI: true }, { CI: null }, { CI: ["1"] }, ["CI=1"], "CI=1", null, undefined,
    ]) expect(() => decodeToBox(frame(env))).toThrow(/unexpected frame/);
  });
});
