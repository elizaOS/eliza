import { describe, expect, it } from "vitest";
import { depotEnv } from "../depot.ts";

const env = (nodeBin: string, path: string) =>
  depotEnv({ depot: { root: "/depot", store: "copied" }, repoKey: "repo", nodeBin, path, turboLinked: true });

describe("depotEnv", () => {
  it("puts no empty segment on PATH, where a shell would search the worktree itself", () => {
    expect(env("/node/bin", "/usr/local/bin:/usr/bin:/bin").PATH).toBe("/node/bin:/usr/local/bin:/usr/bin:/bin");
    expect(env("/node/bin", "").PATH).toBe("/node/bin");
    expect(env("/node/bin", ":/usr/bin:").PATH).toBe("/node/bin:/usr/bin");
    expect(env("/node/bin", "/usr/bin::/bin").PATH).toBe("/node/bin:/usr/bin:/bin");
    expect(env("", "/usr/bin").PATH).toBe("/usr/bin");
  });
});
