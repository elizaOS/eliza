import { describe, expect, it } from "vitest";
import { builtDependencyLists } from "../../upgrade.ts";

describe("builtDependencyLists", () => {
  it("keeps an allowBuilds entry written with a trailing comment", () => {
    const out = builtDependencyLists("allowBuilds:\n  esbuild: true # needed for the native binary\n  sharp: false # prebuilt instead\n");
    expect(out).toContain("onlyBuiltDependencies:\n  - esbuild");
    expect(out).toContain("ignoredBuiltDependencies:\n  - sharp");
    expect(out).not.toContain("allowBuilds");
  });
  it("still reads a plain entry", () => {
    expect(builtDependencyLists("allowBuilds:\n  esbuild: true\n")).toContain("- esbuild");
  });
});
