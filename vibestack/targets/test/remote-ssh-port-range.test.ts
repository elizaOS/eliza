import { describe, expect, it } from "vitest";
import { repoUrl, type SshTarget } from "../../remote/ssh.ts";

const target = (port: number | null): SshTarget => ({ host: "box.example", port, user: "dev", identityFile: null, hostKeyAlias: null, knownHostsFile: null });

describe("repoUrl", () => {
  it("dials no ssh port that cannot exist", () => {
    expect(repoUrl(target(2222), "repo")).toBe("ssh://dev@box.example:2222/~/.vibestack/repos/repo.git");
    for (const port of [0, -1, 65536, 22.5, Number.NaN, null])
      expect(repoUrl(target(port), "repo")).toBe("ssh://dev@box.example/~/.vibestack/repos/repo.git");
  });
});
