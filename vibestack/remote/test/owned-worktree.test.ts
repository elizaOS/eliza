import { describe, expect, it } from "vitest";
import { ownedWorktree } from "../box.ts";

describe("owned worktree parsing", () => {
  it("takes over no worktree an owned file cannot name", () => {
    expect(ownedWorktree("/home/box/vs/key", "/home/box")).toBe("/home/box/vs/key");
    expect(ownedWorktree("/home/box/vs/key\n", "/home/box")).toBe("/home/box/vs/key");
    expect(ownedWorktree("/", "/home/box")).toBeUndefined();
    expect(ownedWorktree("/home/box", "/home/box")).toBeUndefined();
    expect(ownedWorktree("/home/box/", "/home/box")).toBeUndefined();
    expect(ownedWorktree("relative/key", "/home/box")).toBeUndefined();
    expect(ownedWorktree("\n", "/home/box")).toBeUndefined();
    expect(ownedWorktree("", "/home/box")).toBeUndefined();
    expect(ownedWorktree(null, "/home/box")).toBeUndefined();
  });
});
