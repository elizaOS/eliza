import { describe, expect, it } from "@effect/vitest";
import { limitOf } from "../../memory.ts";

describe("limitOf", () => {
  it("reads no limit from an empty or blank memory file", () => {
    expect(limitOf("/cg", (file) => (file.endsWith("memory.max") ? "" : "max"))).toBeUndefined();
    expect(limitOf("/cg", (file) => (file.endsWith("memory.max") ? "8589934592" : "  \n"))).toBe(8589934592);
  });

  it("reads no limit from a spelling that is not a byte count", () => {
    expect(limitOf("/cg", () => "-1")).toBeUndefined();
    expect(limitOf("/cg", () => "0x1000")).toBeUndefined();
    expect(limitOf("/cg", () => "max")).toBeUndefined();
  });

  it("still takes the smaller of memory.max and memory.high", () => {
    expect(limitOf("/cg", (file) => (file.endsWith("memory.max") ? "8589934592\n" : "4294967296\n"))).toBe(4294967296);
  });
});
