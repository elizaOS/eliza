import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher rule without a responder", () => {
  it("consumes no call or history when the matched rule cannot respond", () => {
    const seen: number[] = [];
    const matcher = createCannedMatcher({
      rules: [
        { id: "broken", path: "/broken" },
        { respond: (_req, ctx) => { seen.push(ctx.callCount); return "ok"; } },
      ],
    });
    expect(() => matcher.match({ path: "/broken" })).toThrow(/defines neither/);
    expect(matcher.callCount).toBe(0);
    expect(matcher.calls).toEqual([]);
    expect(matcher.match({ path: "/fine" })).toBe("ok");
    expect(seen).toEqual([1]);
    expect(() => matcher.match({ path: "/broken" })).toThrow(/defines neither/);
    expect(matcher.callCount).toBe(1);
    expect(matcher.calls).toHaveLength(1);
  });
});
