import { describe, expect, it } from "vitest";
import { pruneFlags } from "../../remote/tree.ts";

describe("pruneFlags", () => {
  it("looks under a pruned directory a globstar include names", () => {
    expect(pruneFlags(["**/*.json"])).toEqual(["-x", "node_modules"]);
    expect(pruneFlags(["**"])).toEqual(["-x", "node_modules"]);
    expect(pruneFlags(["src/**/*.json"])).toEqual(["-x", "node_modules", "-x", ".turbo/", "-x", ".spec-cache/", "-x", "dist/", "-x", "gen/"]);
    expect(pruneFlags(["dist/**"])).toEqual(["-x", "node_modules", "-x", ".turbo/", "-x", ".spec-cache/", "-x", "gen/"]);
    expect(pruneFlags(["src/*.json"])).toEqual(["-x", "node_modules", "-x", ".turbo/", "-x", ".spec-cache/", "-x", "dist/", "-x", "gen/"]);
  });
});
