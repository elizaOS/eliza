import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../../emulate/fixtures.ts";

describe("canned matcher call count", () => {
  it("counts a request that matched no rule", () => {
    const matcher = createCannedMatcher<{ text: string }, string>({
      rules: [{ textContains: "hello", callCount: 2, respond: "second" }],
    });
    expect(() => matcher.match({ text: "goodbye" })).toThrow("unmatched request");
    expect(matcher.callCount).toBe(1);
    expect(matcher.match({ text: "hello" })).toBe("second");
    expect(matcher.callCount).toBe(2);
  });
});
