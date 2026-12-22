import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher empty textContains", () => {
  it("does not match every request on an empty needle list or needle", () => {
    for (const textContains of [[], [""]] as const) {
      const matcher = createCannedMatcher<{ text: string }, string>({
        strict: false,
        fallback: () => "fallback",
        rules: [{ textContains, respond: "matched" }],
      });
      expect(matcher.match({ text: "anything" })).toBe("fallback");
    }
  });
  it("still matches a real needle", () => {
    const matcher = createCannedMatcher<{ text: string }, string>({
      rules: [{ textContains: "hello", respond: "matched" }],
    });
    expect(matcher.match({ text: "say hello" })).toBe("matched");
  });
});
