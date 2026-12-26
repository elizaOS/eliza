import { describe, expect, it } from "vitest";
import { holdsFile } from "../box.ts";

describe("held-open fd links", () => {
  it("sees a lock still held after it was unlinked", () => {
    const lock = "/home/u/wt/.git/index.lock";
    expect(holdsFile(lock, lock)).toBe(true);
    expect(holdsFile(`${lock} (deleted)`, lock)).toBe(true);
    expect(holdsFile("/home/u/wt/.git/index.lock2", lock)).toBe(false);
    expect(holdsFile("/home/u/wt/.git/index.lock (deleted)2", lock)).toBe(false);
    expect(holdsFile("socket:[123]", lock)).toBe(false);
  });
});
