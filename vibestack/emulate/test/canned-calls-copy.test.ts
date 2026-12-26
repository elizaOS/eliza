import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher calls", () => {
  it("hands out a copy, so mutating it cannot erase the recorded history", () => {
    const matcher = createCannedMatcher<{ text: string }, string>({
      rules: [{ textContains: "hello", respond: "hi" }],
    });
    expect(matcher.match({ text: "hello" })).toBe("hi");
    (matcher.calls as unknown as unknown[]).length = 0;
    expect(matcher.callCount).toBe(1);
    expect(matcher.calls).toHaveLength(1);
    expect(matcher.calls[0]?.ruleId).toContain("textContains");
  });
});
