import { describe, expect, it } from "vitest";
import { extractShape } from "../../emulate/verify.ts";

describe("volatile timestamps", () => {
  it("marks no status count as a volatile timestamp", () => {
    expect(extractShape({ status: 1_700_000_000, created_at: 1_700_000_000, createdAt: 1_700_000_000 })).toEqual({
      kind: "object",
      fields: {
        createdAt: { kind: "number", volatile: "unix-timestamp" },
        created_at: { kind: "number", volatile: "unix-timestamp" },
        status: { kind: "number" },
      },
    });
  });
});
