import { describe, expect, it } from "vitest";
import { scopeRetryFresh } from "../box.ts";

describe("failed scope probe cache", () => {
  it("trusts no probe stamped in the future", () => {
    const now = 1_800_000_000_000;
    expect(scopeRetryFresh(`0:${now - 60_000}`, now)).toBe(true);
    expect(scopeRetryFresh(`0:${now - 600_000}`, now)).toBe(false);
    expect(scopeRetryFresh(`0:${now + 86_400_000}`, now)).toBe(false);
    expect(scopeRetryFresh("0:" + "9".repeat(400), now)).toBe(false);
    expect(scopeRetryFresh("0", now)).toBe(false);
    expect(scopeRetryFresh("1", now)).toBe(false);
    expect(scopeRetryFresh("", now)).toBe(false);
  });
});
