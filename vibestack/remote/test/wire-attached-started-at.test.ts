import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (startedAt: unknown) => JSON.stringify({ t: "attached", run: "run-1", startedAt, phase: "running", trimmed: false });

describe("wire attached", () => {
  it("attaches to no job that started before time the frame can name", () => {
    expect(decodeFromBox(frame(1_700_000_000_000))).toMatchObject({ t: "attached", startedAt: 1_700_000_000_000 });
    for (const startedAt of [0, -1, 1.5, "now", null]) {
      expect(() => decodeFromBox(frame(startedAt))).toThrow(/bad attached/);
    }
  });
});
