import { describe, expect, it } from "vitest";
import { parseProcStatus } from "../../memory.ts";

describe("parseProcStatus", () => {
  it("reads no parent or memory size from a line with trailing junk", () => {
    expect(parseProcStatus("PPid:\t123abc\nVmRSS:\t10 kB\n")).toBeUndefined();
    expect(parseProcStatus("PPid:\t123\nVmRSS:\t10 kBfoo\nVmSwap:\t2 kB\n"))
      .toEqual({ ppid: 123, rss: 0, swap: 2048 });
    expect(parseProcStatus("PPid:\t123\nVmRSS:\t10 kB\nVmSwap:\t2 kB\n"))
      .toEqual({ ppid: 123, rss: 10240, swap: 2048 });
  });
});
