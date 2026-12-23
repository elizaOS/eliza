import { describe, expect, it } from "vitest";
import { asNumber } from "../server.ts";

describe("asNumber spelling", () => {
  it("reads no number from a spelling that is not one", () => {
    expect(asNumber("0x10")).toBeUndefined();
    expect(asNumber("1e3")).toBeUndefined();
    expect(asNumber("0b101")).toBeUndefined();
    expect(asNumber("Infinity")).toBeUndefined();
    expect(asNumber("1_000")).toBeUndefined();
  });

  it("keeps plain decimal spellings", () => {
    expect(asNumber(" 2.5 ")).toBe(2.5);
    expect(asNumber("+120")).toBe(120);
    expect(asNumber(".5")).toBe(0.5);
    expect(asNumber("5.")).toBe(5);
  });

  it("reads no non-finite number from a huge digit string", () => {
    expect(asNumber("9".repeat(400))).toBeUndefined();
  });
});
