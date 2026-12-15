import { describe, expect, it } from "vitest";
import { codeDirOf } from "../../util.ts";

describe("codeDirOf", () => {
  it("matches a code dir however repeated slashes and dot segments spell either side", () => {
    expect(codeDirOf("././packages//foo/./src/x.ts", ["packages/foo/"])).toBe("packages/foo/");
    expect(codeDirOf("packages/foo/src/x.ts", ["./packages//foo", "packages/./foo/"])).toBe("packages/foo/");
    expect(codeDirOf("packages//foo//src/x.ts")).toBe("packages/foo/");
    expect(codeDirOf(".\\packages\\.\\foo\\src\\x.ts", ["packages\\foo"])).toBe("packages/foo/");
  });
  it("still returns the root for paths outside every code dir", () => {
    expect(codeDirOf("packages/foobar/src/x.ts", ["packages/foo/"])).toBe("");
    expect(codeDirOf("src/x.ts")).toBe("");
    expect(codeDirOf("packages/foo")).toBe("");
  });
});
