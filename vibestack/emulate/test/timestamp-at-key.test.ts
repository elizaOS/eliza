import { describe, expect, it } from "vitest";
import { extractShape } from "../verify.ts";

describe("extractShape unix timestamp keys", () => {
  it("does not treat a key merely containing 'at' as a timestamp", () => {
    expect(
      extractShape({ status: 1_700_000_000, format: 1_700_000_000, state: 1_700_000_000 }),
    ).toEqual({
      kind: "object",
      fields: {
        format: { kind: "number" },
        state: { kind: "number" },
        status: { kind: "number" },
      },
    });
  });
  it("still treats an '_at' or camelCase 'At' key as a timestamp", () => {
    expect(extractShape({ created_at: 1_700_000_000, startedAt: 1_700_000_000 })).toEqual({
      kind: "object",
      fields: {
        created_at: { kind: "number", volatile: "unix-timestamp" },
        startedAt: { kind: "number", volatile: "unix-timestamp" },
      },
    });
  });
});
