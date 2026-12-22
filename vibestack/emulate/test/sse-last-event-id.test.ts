import { describe, expect, it } from "vitest";
import { parseSseStream } from "../verify.ts";

describe("parseSseStream last event id", () => {
  it("carries the most recent id into frames without their own id field", () => {
    const frames = parseSseStream("id: 42\ndata: a\n\ndata: b\n\nid: 43\ndata: c\n\n");
    expect(frames.map((f) => f.id)).toEqual(["42", "42", "43"]);
    expect(frames.map((f) => f.data)).toEqual(["a", "b", "c"]);
  });
  it("emits no frame for an id-only block", () => {
    expect(parseSseStream("id: 42\n\ndata: a\n\n")).toEqual([{ id: "42", data: "a" }]);
  });
});
