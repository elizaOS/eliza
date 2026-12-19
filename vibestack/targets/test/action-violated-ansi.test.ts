import { describe, expect, it } from "vitest";
import { violated } from "../../action.ts";

describe("violated", () => {
  it("reads Quint's last word through ANSI colour", () => {
    expect(violated({ status: 1, stderr: "running\n\x1b[31merror: Invariant violated\x1b[0m\n" })).toBe(true);
    expect(violated({ status: 1, stderr: "\x1b[1;31merror:\x1b[0m Invariant violated\n" })).toBe(true);
  });
  it("still requires status 1 and the line last", () => {
    expect(violated({ status: 1, stderr: "error: Invariant violated\n" })).toBe(true);
    expect(violated({ status: 0, stderr: "\x1b[31merror: Invariant violated\x1b[0m\n" })).toBe(false);
    expect(violated({ status: 1, stderr: "\x1b[31merror: Invariant violated\x1b[0m\nmore\n" })).toBe(false);
  });
});
