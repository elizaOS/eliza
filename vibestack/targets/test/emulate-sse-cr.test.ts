import { describe, expect, it } from "vitest";
import { parseSseStream } from "../../emulate/verify.ts";

describe("SSE carriage-return line endings", () => {
  it("reads a stream whose lines end in bare carriage returns", () => {
    expect(parseSseStream("event: ping\rdata: {\"n\":1}\r\rid: 7\rdata: done\r\r")).toEqual([
      { event: "ping", data: { n: 1 } },
      { id: "7", data: "done" },
    ]);
  });
  it("still reads LF and CRLF streams", () => {
    expect(parseSseStream("data: a\n\ndata: b\r\n\r\n")).toEqual([{ data: "a" }, { data: "b" }]);
  });
});
