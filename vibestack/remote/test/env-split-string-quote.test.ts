import { describe, expect, it } from "vitest";
import { scriptOf } from "../project.ts";

describe("scriptOf through env -S", () => {
  it("keeps a quoted assignment one word, so the program after it is named", () => {
    expect(scriptOf("vsr", ["env", "-S", 'FOO="a b" pnpm dev'])).toBe("dev");
    expect(scriptOf("vsr", ["env", "--split-string=FOO='a b' pnpm verify"])).toBe("verify");
    expect(scriptOf("vsr", ["env", "-S", "FOO=a\\ b pnpm build"])).toBe("build");
    expect(scriptOf("vsr", ["env", "-S", "FOO=bar pnpm test"])).toBe("test");
  });
});
