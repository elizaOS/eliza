import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (repo: unknown) => JSON.stringify({ n: 1, t: "need", state: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", repo });

describe("wire need", () => {
  it("asks for history into no repository the box does not keep", () => {
    expect(decodeFromBox(frame("~/.vibestack/repos/my-repo.git"))).toMatchObject({ n: 1, frame: { t: "need", repo: "~/.vibestack/repos/my-repo.git" } });
    for (const repo of ["", "   ", "/etc/passwd", "~/.vibestack/repos/../x.git", "~/.vibestack/repos/a/b.git", "~/.vibestack/repos/.git", 42]) {
      expect(() => decodeFromBox(frame(repo))).toThrow(/unexpected frame/);
    }
  });
});
