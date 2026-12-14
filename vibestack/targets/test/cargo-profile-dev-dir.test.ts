import { describe, expect, it } from "vitest";
import { resolveCargoTargetExecutable } from "../shared.ts";

const parsed = (profile?: string, release = false) => ({
  binName: "app",
  buildArgs: [],
  binArgs: [],
  release,
  profile,
  targetDir: "/proj/target",
});

describe("resolveCargoTargetExecutable", () => {
  it("maps built-in profiles to the directory cargo writes", () => {
    expect(resolveCargoTargetExecutable(parsed("dev"), "/proj", {})).toBe("/proj/target/debug/app");
    expect(resolveCargoTargetExecutable(parsed("test"), "/proj", {})).toBe("/proj/target/debug/app");
    expect(resolveCargoTargetExecutable(parsed("bench"), "/proj", {})).toBe("/proj/target/release/app");
    expect(resolveCargoTargetExecutable(parsed("custom"), "/proj", {})).toBe("/proj/target/custom/app");
    expect(resolveCargoTargetExecutable(parsed(undefined, true), "/proj", {})).toBe("/proj/target/release/app");
  });
});
