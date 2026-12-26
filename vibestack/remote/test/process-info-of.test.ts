import { describe, expect, it } from "vitest";
import { processInfoOf } from "../box.ts";

// Fields after the comm: state, ppid, pgrp, sid, then filler to utime/stime/cutime/cstime (11-14) and rss pages (21).
const stat = (over: Record<number, string> = {}) => {
  const fields = ["S", "1", "123", "123", "0", "0", "0", "0", "0", "0", "0", "10", "5", "2", "1", "0", "0", "0", "0", "0", "0", "25"];
  for (const [i, value] of Object.entries(over)) fields[Number(i)] = value;
  return `123 (my proc) ${fields.join(" ")}`;
};

describe("/proc stat parsing", () => {
  it("drops a process the stat line does not report whole", () => {
    expect(processInfoOf(stat(), 4096)).toEqual({ ppid: 1, pgrp: 123, sid: 123, rss: 25 * 4096, cpu: 18 });
    expect(processInfoOf("123 (proc) S 1", 4096)).toBeNull();
    expect(processInfoOf(stat({ 1: "x" }), 4096)).toBeNull();
    expect(processInfoOf(stat({ 21: "-5" }), 4096)).toBeNull();
    expect(processInfoOf(stat({ 11: "9".repeat(400) }), 4096)).toBeNull();
    expect(processInfoOf("no comm at all", 4096)).toBeNull();
  });
});
