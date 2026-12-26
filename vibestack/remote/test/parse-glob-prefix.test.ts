import { describe, expect, it } from "vitest";
import { isOutput, parseRemoteProject, requirementsFor, returnsToLaptop } from "../project.ts";

describe("remote glob spelling", () => {
  it("reads a glob written with a leading ./ as the files it names", () => {
    const parsed = parseRemoteProject({ include: ["./.env", "././secrets/**"], outputs: ["./gen/**"], lazyOutputs: ["./gen/traces/**"] }, "x", "strict");
    expect(parsed.include).toEqual([".env", "secrets/**"]);
    const needs = requirementsFor([parsed], null);
    expect(isOutput(needs, "gen/report.txt")).toBe(true);
    expect(returnsToLaptop(needs, "gen/traces/run.log")).toBe(false);
    expect(returnsToLaptop(needs, "gen/report.txt")).toBe(true);
  });
  it("still refuses a glob that names no file, or one outside the worktree", () => {
    expect(() => parseRemoteProject({ include: ["."] }, "x", "strict")).toThrow(/include/);
    expect(() => parseRemoteProject({ include: ["./"] }, "x", "strict")).toThrow(/include/);
    expect(() => parseRemoteProject({ include: ["./../secret"] }, "x", "strict")).toThrow(/include/);
  });
});
