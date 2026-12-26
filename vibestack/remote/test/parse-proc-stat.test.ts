import { describe, expect, it } from "vitest";
import { parseProcStat } from "../box.ts";

const line = (over: Record<number, string> = {}, comm = "node") => {
  const fields = Array.from({ length: 22 }, () => "0");
  fields[0] = "S";
  fields[1] = "1";
  fields[2] = "42";
  fields[3] = "42";
  fields[11] = "10";
  fields[12] = "5";
  fields[13] = "1";
  fields[14] = "2";
  fields[21] = "100";
  for (const [index, value] of Object.entries(over)) fields[Number(index)] = value;
  return `42 (${comm}) ${fields.join(" ")}`;
};

describe("process table parsing", () => {
  it("names no group a stat line cannot name as one session", () => {
    expect(parseProcStat(line(), 4096)).toEqual({ ppid: 1, pgrp: 42, sid: 42, rss: 409600, cpu: 18 });
    expect(parseProcStat(line({}, "a b) c"), 4096)?.pgrp).toBe(42);
    for (const pgrp of ["1", "0", "-5", "42.5", "x", ""]) {
      expect(parseProcStat(line({ 2: pgrp }), 4096)).toBeNull();
    }
    expect(parseProcStat(line({ 3: "0" }), 4096)).toBeNull();
    expect(parseProcStat(line({ 1: "-1" }), 4096)).toBeNull();
    expect(parseProcStat(line({ 11: "x" }), 4096)).toBeNull();
    expect(parseProcStat(line({ 21: "-1" }), 4096)).toBeNull();
    expect(parseProcStat(line({ 21: "99999999999999999999" }), 4096)).toBeNull();
    expect(parseProcStat("42 (node) S 1 42 42", 4096)).toBeNull();
    expect(parseProcStat("42 node S 1 42 42", 4096)).toBeNull();
    expect(parseProcStat(line(), 0)).toBeNull();
  });
});
