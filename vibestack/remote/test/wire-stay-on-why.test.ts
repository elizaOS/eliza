import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (by: unknown, why: unknown) => JSON.stringify({ n: 1, t: "stay-on", by, why });

describe("wire stay-on", () => {
  it("blames no laptop for a renewal failure it cannot name", () => {
    expect(decodeFromBox(frame("self", ""))).toMatchObject({ n: 1, frame: { t: "stay-on", by: "self" } });
    expect(decodeFromBox(frame("laptop", "exit 1"))).toMatchObject({ n: 1, frame: { t: "stay-on", by: "laptop" } });
    for (const [by, why] of [["laptop", ""], ["self", "exit 1"], ["laptop", 42], ["nobody", ""]]) {
      expect(() => decodeFromBox(frame(by, why))).toThrow(/unexpected frame/);
    }
  });
});
