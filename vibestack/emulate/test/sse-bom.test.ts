import { describe, expect, it } from "vitest";
import { parseSseStream } from "../verify.ts";

describe("parseSseStream byte order mark", () => {
  it("reads the first frame past a leading BOM", () => {
    expect(parseSseStream("\uFEFFdata: x\n\n")).toEqual([{ data: "x" }]);
  });
  it("keeps a stream without a BOM unchanged", () => {
    expect(parseSseStream("data: x\n\n")).toEqual([{ data: "x" }]);
  });
});
