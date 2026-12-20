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

describe("wire start command", () => {
  it("runs no command the frame does not name", () => {
    expect(decodeToBox(frame(run))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ ...run, argv: ["pnpm", ""] }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const argv of [[""], ["   "], ["\t"], [7, "test"]]) {
      expect(() => decodeToBox(frame({ ...run, argv }))).toThrow(/unexpected frame/);
    }
  });
});
