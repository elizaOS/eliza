import path from "node:path";
import { describe, expect, it } from "vitest";
import { absoluteEntries } from "../../path-entries.ts";

describe("the PATH a check runs on", () => {
  it("drops the relative entries pnpm exec and an empty entry put on PATH, and keeps the rest in order", () => {
    expect(absoluteEntries("./node_modules/.bin:/repo/node_modules/.bin:/usr/bin", ":", path.posix.isAbsolute)).toBe("/repo/node_modules/.bin:/usr/bin");
    expect(absoluteEntries("/a::/b:bin:.", ":", path.posix.isAbsolute)).toBe("/a:/b");
    expect(absoluteEntries(".\\node_modules\\.bin;C:\\repo\\node_modules\\.bin;C:\\Windows", ";", path.win32.isAbsolute)).toBe("C:\\repo\\node_modules\\.bin;C:\\Windows");
  });

  it("leaves a PATH as it is where it has no relative entry, or no absolute one to keep", () => {
    expect(absoluteEntries("/usr/local/bin:/usr/bin", ":", path.posix.isAbsolute)).toBe("/usr/local/bin:/usr/bin");
    expect(absoluteEntries("./node_modules/.bin", ":", path.posix.isAbsolute)).toBe("./node_modules/.bin");
    expect(absoluteEntries(undefined)).toBeUndefined();
  });
});
