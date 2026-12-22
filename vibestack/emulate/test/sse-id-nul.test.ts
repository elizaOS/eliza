import { describe, expect, it } from "vitest";
import { parseSseStream } from "../verify.ts";

describe("parseSseStream id field", () => {
  it("ignores an id containing a NUL character", () => {
    expect(parseSseStream("id: a\u0000b\ndata: x\n\n")).toEqual([{ data: "x" }]);
  });
  it("keeps a plain id", () => {
    expect(parseSseStream("id: abc\ndata: x\n\n")).toEqual([{ id: "abc", data: "x" }]);
  });
});
