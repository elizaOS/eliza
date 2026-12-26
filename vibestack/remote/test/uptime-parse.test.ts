import { describe, expect, it } from "vitest";
import { parseUptime } from "../prepare.ts";

describe("parseUptime", () => {
  it("reads a spelled uptime and no other", () => {
    expect(parseUptime("123.45 678.90\n")).toBe(123.45);
    expect(parseUptime("0 0")).toBe(0);
    expect(parseUptime("")).toBeNull();
    expect(parseUptime("soon 678")).toBeNull();
    expect(parseUptime("-5 678")).toBeNull();
    expect(parseUptime("Infinity 678")).toBeNull();
  });
});
