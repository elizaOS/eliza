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

const frame = (needs: unknown) => JSON.stringify({ n: 1, t: "start", run: { ...run, needs } });
describe("wire start needs env", () => {
  it("starts no run whose needs name no environment the frame did not send", () => {
    expect(decodeToBox(frame(run.needs))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ ...run.needs, envNames: [], envValues: {} }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const needs of [
      { ...run.needs, envNames: "CI" }, { ...run.needs, envNames: ["1CI"] }, { ...run.needs, envNames: ["A-B"] }, { ...run.needs, envNames: [42] },
      { ...run.needs, envValues: [] }, { ...run.needs, envValues: { "1CI": "1" } }, { ...run.needs, envValues: { CI: 1 } }, { ...run.needs, envValues: null },
    ]) expect(() => decodeToBox(frame(needs))).toThrow(/unexpected frame/);
  });
});
