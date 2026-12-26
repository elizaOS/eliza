import { describe, expect, it } from "vitest";
import { bootedAtFrom } from "../box.ts";

const now = 1_700_000_001_000;

describe("boot time parsing", () => {
  it("reads no boot time a stat file cannot name as this boot", () => {
    expect(bootedAtFrom("cpu 1 2 3\nbtime 1700000000\nprocesses 9\n", now)).toBe(1_700_000_000_000);
    expect(bootedAtFrom(`btime ${"9".repeat(400)}\n`, now)).toBe(0);
    expect(bootedAtFrom("btime 9999999999\n", now)).toBe(0);
    expect(bootedAtFrom("btime 1700000002\n", now)).toBe(0);
    expect(bootedAtFrom("btime 0\n", now)).toBe(0);
    expect(bootedAtFrom("cpu 1 2 3\n", now)).toBe(0);
    expect(bootedAtFrom("", now)).toBe(0);
  });
});
