import { describe, expect, it } from "vitest";
import { parseSseStream } from "../verify.ts";

describe("SSE stream parsing", () => {
  it("invents no frame from an event name alone", () => {
    expect(parseSseStream("event: ping\n\n")).toEqual([]);
    expect(parseSseStream("id: 7\n\n")).toEqual([]);
    expect(parseSseStream("event: ping\n\ndata: x\n\n")).toEqual([{ data: "x" }]);
    expect(parseSseStream("id: 7\nevent: ping\ndata: x\n\n")).toEqual([{ id: "7", event: "ping", data: "x" }]);
  });
});
