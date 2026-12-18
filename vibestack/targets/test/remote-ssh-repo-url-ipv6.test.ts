import { describe, expect, it } from "vitest";
import { repoUrl, type SshTarget } from "../../remote/ssh.ts";

describe("repo urls", () => {
  it("brackets a bracketed IPv6 host only once", () => {
    const target = (host: string): SshTarget => ({ host, port: 2222, user: "ana", identityFile: null, hostKeyAlias: null, knownHostsFile: null });
    expect(repoUrl(target("[2001:db8::1]"), "shop")).toBe("ssh://ana@[2001:db8::1]:2222/~/.vibestack/repos/shop.git");
    expect(repoUrl(target("2001:db8::1"), "shop")).toBe("ssh://ana@[2001:db8::1]:2222/~/.vibestack/repos/shop.git");
    expect(repoUrl(target("box.example"), "shop")).toBe("ssh://ana@box.example:2222/~/.vibestack/repos/shop.git");
  });
});
