import { describe, expect, it } from "vitest";
import { absoluteEntries } from "../../path-entries.ts";

describe("absoluteEntries quoted entries", () => {
  it("keeps a quoted absolute entry beside an unquoted one", () => {
    const isAbsolute = (entry: string) => /^[A-Za-z]:\\/.test(entry);
    expect(absoluteEntries('"C:\\tools";relative;C:\\bin', ";", isAbsolute)).toBe("C:\\tools;C:\\bin");
  });
});
