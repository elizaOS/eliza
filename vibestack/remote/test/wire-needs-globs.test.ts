import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const sha = "a".repeat(40);
const run = {
  agent: "0123456789abcdef", repoKey: "repo-abc123", key: "wt-abc123", worktree: "/home/u/repo", home: "/home/u",
  cwd: "", origin: null, upstream: null, state: sha, tree: sha, head: null, delivered: null,
  argv: ["pnpm", "test"], script: "test", env: { CI: "1" },
  needs: { lifetime: { kind: "result", ceilingMs: 1000, stallMs: 1000 }, include: ["**/.env"], outputs: ["gen/**"], lazyOutputs: ["gen/traces/**"] },
  job: "b".repeat(32), stayOn: null, packs: null,
};
const frame = (value: unknown) => JSON.stringify({ n: 1, t: "start", run: value });

describe("wire start needs globs", () => {
  it("keeps no files by a glob list the frame did not send", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ ...run, needs: { ...run.needs, include: [], outputs: [], lazyOutputs: [] } }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, include: "**/.env" }, { ...run.needs, outputs: null },
      { ...run.needs, lazyOutputs: [7] }, { ...run.needs, include: undefined },
    ]) expect(() => decodeToBox(frame({ ...run, needs }))).toThrow(/unexpected frame/);
  });
});
