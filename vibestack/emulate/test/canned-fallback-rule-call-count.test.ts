import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher fallback", () => {
  it("counts successive fallback hits in ruleCallCount", () => {
    const matcher = createCannedMatcher({
      strict: false,
      rules: [{ textContains: "never-present", respond: "rule" }],
      fallback: (_req, ctx) => ctx.ruleCallCount,
    });
    expect(matcher.match({ text: "a" })).toBe(1);
    expect(matcher.match({ text: "b" })).toBe(2);
    matcher.reset();
    expect(matcher.match({ text: "c" })).toBe(1);
  });
});
