import { describe, expect, it } from "vitest";
import { absoluteEntries } from "../../path-entries.ts";

describe("absolute path entries", () => {
  it("keeps each absolute entry once", () => {
    expect(absoluteEntries("/a:/b:/a", ":", (entry) => entry.startsWith("/"))).toBe("/a:/b");
    expect(absoluteEntries("./bin:/a:/a", ":", (entry) => entry.startsWith("/"))).toBe("/a");
    expect(absoluteEntries("./bin", ":", (entry) => entry.startsWith("/"))).toBe("./bin");
    expect(absoluteEntries("/a/:/a", ":", (entry) => entry.startsWith("/"))).toBe("/a/");
    expect(absoluteEntries("/a/.:/a", ":", (entry) => entry.startsWith("/"))).toBe("/a/.");
  });
});
