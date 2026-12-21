import { expect, it } from "vitest";
import { destination, gitSshCommand, repoUrl, type SshTarget } from "../ssh.ts";

const target = (over: Partial<SshTarget> = {}): SshTarget => ({
  host: "box.example.test",
  port: null,
  user: "eliza",
  identityFile: null,
  hostKeyAlias: null,
  knownHostsFile: null,
  ...over,
});

it("refuses an SSH destination spelled as an option", () => {
  expect(destination(target())).toBe("eliza@box.example.test");
  expect(destination(target({ host: "::1", user: null }))).toBe("::1");
  expect(repoUrl(target({ host: "::1", port: 2222 }), "sample")).toBe(
    "ssh://eliza@[::1]:2222/~/.vibestack/repos/sample.git",
  );

  const injectedHost = target({ host: "-oProxyCommand=touch /tmp/pwn", user: null });
  expect(() => destination(injectedHost)).toThrow("Invalid SSH destination");
  expect(() => gitSshCommand(injectedHost)).toThrow("Invalid SSH destination");
  expect(() => repoUrl(injectedHost, "sample")).toThrow("Invalid SSH destination");

  const injectedUser = target({ user: "-oProxyCommand=touch /tmp/pwn" });
  expect(() => destination(injectedUser)).toThrow("Invalid SSH destination");
  expect(() => repoUrl(injectedUser, "sample")).toThrow("Invalid SSH destination");

  expect(() => destination(target({ host: "box example.test" }))).toThrow("Invalid SSH destination");
  expect(() => destination(target({ host: "" }))).toThrow("Invalid SSH destination");
});
