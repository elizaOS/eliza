import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher RegExp rules", () => {
  it("does not mutate the caller's RegExp lastIndex", () => {
    const pattern = /\/v1/g;
    pattern.lastIndex = 1;
    const matcher = createCannedMatcher({
      rules: [{ path: pattern, respond: "ok" }],
    });
    expect(matcher.match({ path: "/v1/models" })).toBe("ok");
    expect(pattern.lastIndex).toBe(1);
  });

  it("matches with a frozen RegExp", () => {
    const pattern = Object.freeze(/\/v1/g);
    const matcher = createCannedMatcher({
      rules: [{ path: pattern, respond: "ok" }],
    });
    expect(matcher.match({ path: "/v1/models" })).toBe("ok");
  });
});
