import { describe, expect, it } from "vitest";
import { safePath } from "../../remote/tree.ts";

describe("sync path", () => {
  it("admits no path spelled for windows outside the worktree", () => {
    expect(safePath("..\\outside.txt")).toBe(false);
    expect(safePath("C:\\outside.txt")).toBe(false);
    expect(safePath("a/.GIT/config")).toBe(false);
    expect(safePath(".git./config")).toBe(false);
    expect(safePath(".git /config")).toBe(false);
    expect(safePath("a/.git./config")).toBe(false);
    expect(safePath("src/index.ts")).toBe(true);
  });
});
