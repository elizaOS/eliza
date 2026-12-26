import { describe, expect, it } from "vitest";
import { oomKillsOf } from "../box.ts";

describe("slice oom_kill parsing", () => {
  it("counts no kill a memory.events file does not report", () => {
    expect(oomKillsOf("low 0\nhigh 0\noom_kill 3\n")).toBe(3);
    expect(oomKillsOf("oom_kill 0\n")).toBe(0);
    expect(oomKillsOf("oom_kill " + "9".repeat(400) + "\n")).toBe(0);
    expect(oomKillsOf("oom_kill 12abc\n")).toBe(0);
    expect(oomKillsOf("oom_kill 1.5\n")).toBe(0);
    expect(oomKillsOf("oom_kill\n")).toBe(0);
    expect(oomKillsOf("")).toBe(0);
  });
});
