import { describe, expect, it } from "vitest";
import { destination, repoUrl, type SshTarget } from "../ssh.ts";

const target = (over: Partial<SshTarget>): SshTarget => ({ host: "box.example", port: null, user: null, identityFile: null, hostKeyAlias: null, knownHostsFile: null, ...over });

describe("ssh blank fields", () => {
  it("reads a blank user as unset instead of dialling ` @host`", () => {
    expect(destination(target({ user: "   " }))).toBe("box.example");
    expect(repoUrl(target({ user: " " }), "repo")).toBe("ssh://box.example/~/.vibestack/repos/repo.git");
  });

  it("trims a padded user and host", () => {
    expect(destination(target({ user: " dev ", host: " box.example " }))).toBe("dev@box.example");
    expect(repoUrl(target({ user: "dev", port: 2222 }), "repo")).toBe("ssh://dev@box.example:2222/~/.vibestack/repos/repo.git");
  });
});
