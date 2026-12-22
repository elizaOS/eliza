import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape punctuation-only request ids", () => {
  it("does not classify separator-only suffixes as volatile request-id", () => {
    for (const id of ["req_------", "msg_______", "trace-______"]) {
      expect(extractShape({ id })).toEqual({
        kind: "object",
        fields: { id: { kind: "string" } },
      });
    }
    expect(extractShape({ id: "req_abc123" })).toEqual({
      kind: "object",
      fields: { id: { kind: "string", volatile: "request-id" } },
    });
  });
});
