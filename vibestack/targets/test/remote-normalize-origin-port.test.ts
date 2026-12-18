import { describe, expect, it } from "vitest";
import { normalizeOrigin } from "../../remote/machine.ts";

describe("normalizeOrigin ssh port", () => {
  it("keeps no ssh port in the repository path", () => {
    expect(normalizeOrigin("ssh://git@github.com:2222/owner/repo.git")).toEqual({ key: "github.com/owner/repo", https: "https://github.com/owner/repo" });
    expect(normalizeOrigin("ssh://github.com/owner/repo")).toEqual({ key: "github.com/owner/repo", https: "https://github.com/owner/repo" });
    expect(normalizeOrigin("git@github.com:owner/repo.git")).toEqual({ key: "github.com/owner/repo", https: "https://github.com/owner/repo" });
    expect(normalizeOrigin("https://github.com/owner/repo.git")).toEqual({ key: "github.com/owner/repo", https: "https://github.com/owner/repo" });
  });
});
