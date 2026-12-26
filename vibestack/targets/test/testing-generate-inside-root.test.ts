import { describe, expect, it } from "vitest";
import { insideRoot } from "../../testing/generate.ts";

describe("generated-test cache bust roots", () => {
  it("keeps a dot-named folder inside its root, and an escaping path out", () => {
    expect(insideRoot(["/work/root"], "/work/root/..foo/x.ts")).toBe(true);
    expect(insideRoot(["/work/root"], "/work/root/src/x.ts")).toBe(true);
    expect(insideRoot(["/work/root"], "/work/outside.ts")).toBe(false);
    expect(insideRoot(["/work/root"], "/work/root")).toBe(false);
    expect(insideRoot(["/work/root"], "/work/root/node_modules/x.ts")).toBe(false);
  });
});
