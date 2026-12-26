import { describe, expect, it } from "vitest";
import { startTimeOf } from "../../memory.ts";

describe("startTimeOf", () => {
  it("reads the start time past a comm holding spaces", () => {
    expect(startTimeOf(`123 (my proc) S ${"0 ".repeat(18)}98765 0`)).toBe("98765");
  });
  it("returns undefined for a stat line with no closing parenthesis", () => {
    expect(startTimeOf(`123 myproc S ${"0 ".repeat(18)}98765 0`)).toBeUndefined();
    expect(startTimeOf(undefined)).toBeUndefined();
    expect(startTimeOf("")).toBeUndefined();
  });
});
