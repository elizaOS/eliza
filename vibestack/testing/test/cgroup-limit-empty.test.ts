import { describe, expect, it } from "vitest";
import { limitOf } from "../../memory.ts";

describe("cgroup memory limit", () => {
  const read = (files: Record<string, string>) => (file: string) =>
    files[file.endsWith("memory.max") ? "memory.max" : "memory.high"];
  it("treats empty and malformed contents as no limit", () => {
    expect(limitOf("/cg", read({ "memory.max": "", "memory.high": "max" }))).toBeUndefined();
    expect(limitOf("/cg", read({ "memory.max": "-5", "memory.high": "max" }))).toBeUndefined();
    expect(limitOf("/cg", read({ "memory.max": "0x1000", "memory.high": "8192" }))).toBe(8192);
  });
  it("still reads a declared byte count", () => {
    expect(limitOf("/cg", read({ "memory.max": "4096\n", "memory.high": "8192" }))).toBe(4096);
  });
});
