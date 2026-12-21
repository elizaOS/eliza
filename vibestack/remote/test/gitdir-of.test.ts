import { describe, expect, it } from "vitest";
import { gitdirOf } from "../box.ts";

describe("gitdir file parsing", () => {
  it("names no git directory a .git file does not name", () => {
    expect(gitdirOf("gitdir: /repo/.git/worktrees/key\n", "/wt")).toBe("/repo/.git/worktrees/key");
    expect(gitdirOf("gitdir: ../.git/worktrees/key\n", "/wt")).toBe("/.git/worktrees/key");
    expect(gitdirOf("/other/repo/.git\n", "/wt")).toBeUndefined();
    expect(gitdirOf("gitdir: \n", "/wt")).toBeUndefined();
    expect(gitdirOf("gitdir:\n", "/wt")).toBeUndefined();
    expect(gitdirOf("gitdir: /repo/.git\nextra\n", "/wt")).toBeUndefined();
    expect(gitdirOf("", "/wt")).toBeUndefined();
  });
});
