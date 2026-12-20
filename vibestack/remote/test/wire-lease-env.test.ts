import { describe, expect, it } from "vitest";
import { leaseMs } from "../wire.ts";

describe("wire lease setting", () => {
  it("falls back when the setting names no positive wait", () => {
    for (const value of [undefined, "", "   ", "soon", "0", "-5", "Infinity"]) expect(leaseMs(value)).toBe(240_000);
  });
  it("keeps a positive wait as written", () => {
    expect(leaseMs("5000")).toBe(5000);
    expect(leaseMs(" 5000 ")).toBe(5000);
  });
});
