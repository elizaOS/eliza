import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape empty nonce/signature", () => {
  it("does not classify blank nonce or signature values as volatile", () => {
    const options = { stripVolatileKeys: false };
    expect(extractShape({ nonce: "" }, options)).toEqual({
      kind: "object",
      fields: { nonce: { kind: "string" } },
    });
    expect(extractShape({ signature: "   " }, options)).toEqual({
      kind: "object",
      fields: { signature: { kind: "string" } },
    });
    expect(extractShape({ nonce: "abc123" }, options)).toEqual({
      kind: "object",
      fields: { nonce: { kind: "string", volatile: "nonce" } },
    });
  });
});
