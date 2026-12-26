import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyChanges, parseTokens } from "../../design/tokens.ts";

const tokens = parseTokens(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../packages/design-system/tokens.json"), "utf8")));

describe("token change padding", () => {
  it("reads a token change past its padding", () => {
    const { tokens: next, diff } = applyChanges(tokens, [{ path: " radius ", value: " 1rem ", reason: " wider " }]);
    expect(next.radius).toBe("1rem");
    expect(diff).toContain("# wider\n- radius:");
    expect(diff).toContain("+ radius: 1rem");
  });
  it("still refuses an unknown padded path", () => {
    expect(() => applyChanges(tokens, [{ path: " bogus ", value: "1rem", reason: "x" }])).toThrow("unknown token path: bogus");
  });
});
