import { describe, expect, it } from "vitest";
import { createCannedMatcher } from "../fixtures.ts";

describe("createCannedMatcher turn extraction", () => {
  it("falls back to callCount for a turn that is not a positive integer", () => {
    const seen: number[] = [];
    const matcher = createCannedMatcher({
      rules: [{ respond: (_req, ctx) => { seen.push(ctx.turn); return "ok"; } }],
    });
    matcher.match({ turn: 0 });
    matcher.match({ turn: -2 });
    matcher.match({ turn: 1.5 });
    matcher.match({ turn: 7 });
    expect(seen).toEqual([1, 2, 3, 7]);
  });
});
