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
describe("wire start script origin", () => {
  it("starts no run whose script or origin is not the text it names", () => {
    expect(decodeToBox(frame({}))).toMatchObject({ n: 1, frame: { t: "start" } });
    expect(decodeToBox(frame({ script: null, origin: "https://github.com/a/b" }))).toMatchObject({ n: 1, frame: { t: "start" } });
    for (const patch of [{ script: 42 }, { script: true }, { script: undefined }, { origin: 42 }, { origin: {} }, { origin: undefined }]) expect(() => decodeToBox(frame(patch))).toThrow(/unexpected frame/);
  });
});
