import { describe, expect, it } from "vitest";
import { decodeStamps, encodeStamps } from "../../toolchain.ts";

describe("decodeStamps", () => {
  it("round-trips grouped stamps, including a bare file name", () => {
    const entries: [string, string][] = [["file.txt", "a"], ["dir/other.txt", "b"]];
    expect(decodeStamps(encodeStamps(entries))).toEqual(entries);
  });
  it("refuses an empty directory or file name", () => {
    expect(decodeStamps([["", [["file.txt", "a"]]]])).toBeUndefined();
    expect(decodeStamps([["dir", [["", "a"]]]])).toBeUndefined();
    expect(decodeStamps([["", [["", "a"]]]])).toBeUndefined();
  });
});
