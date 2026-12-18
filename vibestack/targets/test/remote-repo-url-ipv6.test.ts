import { describe, expect, it } from "vitest";
import { repoUrl, type SshTarget } from "../../remote/ssh.ts";

const target = (host: string): SshTarget => ({ host, port: null, user: "box", identityFile: null, hostKeyAlias: null, knownHostsFile: null });

describe("repoUrl IPv6 host", () => {
  it("brackets an IPv6 host in a repo url only once", () => {
    expect(repoUrl(target("[::1]"), "repo")).toBe("ssh://box@[::1]/~/.vibestack/repos/repo.git");
    expect(repoUrl(target("::1"), "repo")).toBe("ssh://box@[::1]/~/.vibestack/repos/repo.git");
    expect(repoUrl(target("example.com"), "repo")).toBe("ssh://box@example.com/~/.vibestack/repos/repo.git");
  });
});
