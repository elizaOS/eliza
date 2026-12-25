import path from "node:path";
import { describe, expect, it } from "vitest";
import { absoluteEntries } from "../../path-entries.ts";

describe("a quoted PATH entry", () => {
  it("keeps a quoted absolute Windows entry beside an unquoted one, and drops the relative entry", () => {
    expect(
      absoluteEntries('"C:\\Program Files\\node";C:\\Windows;bin', ";", path.win32.isAbsolute),
    ).toBe('"C:\\Program Files\\node";C:\\Windows');
  });

  it("reads a delimiter inside quotes as part of the entry, not as a separator", () => {
    expect(absoluteEntries('"C:\\a;b";bin;C:\\Windows', ";", path.win32.isAbsolute)).toBe(
      '"C:\\a;b";C:\\Windows',
    );
  });

  it("still drops a quoted relative entry", () => {
    expect(absoluteEntries('"bin";C:\\Windows', ";", path.win32.isAbsolute)).toBe("C:\\Windows");
  });

  it("leaves an unquoted PATH as it was", () => {
    expect(absoluteEntries("./node_modules/.bin:/repo/node_modules/.bin:/usr/bin", ":", path.posix.isAbsolute)).toBe(
      "/repo/node_modules/.bin:/usr/bin",
    );
    expect(absoluteEntries("/usr/local/bin:/usr/bin", ":", path.posix.isAbsolute)).toBe("/usr/local/bin:/usr/bin");
    expect(absoluteEntries(undefined)).toBeUndefined();
  });
});
