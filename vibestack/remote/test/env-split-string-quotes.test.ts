import { describe, expect, it } from "vitest";
import { scriptOf } from "../project.ts";

describe("env -S routing", () => {
  it("finds the program past a quoted assignment", () => {
    expect(scriptOf("vsr", ["env", "-S", "FOO='a b' pnpm verify"])).toBe("verify");
    expect(scriptOf("vsr", ["env", '--split-string=BAR="x y" pnpm verify'])).toBe("verify");
    expect(scriptOf("vsr", ["env", "-S", "FOO=bar pnpm verify"])).toBe("verify");
    expect(scriptOf("vsr", ["env", "-S", "FOO=a\\ b pnpm verify"])).toBe("verify");
    expect(scriptOf("vsr", ["env", "-S", 'FOO="a\\nb" pnpm verify'])).toBe("verify");
  });
});
