import { describe, expect, it } from "vitest";
import { formatSseFrame } from "../server.ts";

describe("formatSseFrame", () => {
  it("keeps id, event and data from forging frame lines", () => {
    expect(formatSseFrame({ id: "1\ndata: forged", data: "real" })).toBe("id: 1 data: forged\ndata: real\n\n");
    expect(formatSseFrame({ event: "x\rdata: forged", data: "real" })).toBe("event: x data: forged\ndata: real\n\n");
    expect(formatSseFrame({ data: "a\rdata: forged" })).toBe("data: a\ndata: data: forged\n\n");
  });
  it("serializes undefined data as null", () => {
    expect(formatSseFrame({ data: undefined })).toBe("data: null\n\n");
    expect(formatSseFrame({ data: { a: 1 } })).toBe('data: {"a":1}\n\n');
  });
});
