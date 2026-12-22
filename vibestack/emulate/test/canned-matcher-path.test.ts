import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher path rules", () => {
  it("matches a path rule against an absolute url and a path with a query", () => {
    const matcher = createCannedMatcher({
      rules: [{ path: "/v1/chat", respond: "ok" }],
    });
    expect(matcher.match({ url: "https://api.example.com/v1/chat?stream=1" })).toBe("ok");
    expect(matcher.match({ path: "/v1/chat?stream=1" })).toBe("ok");
    expect(matcher.match({ pathname: "/v1/chat" })).toBe("ok");
  });
});
