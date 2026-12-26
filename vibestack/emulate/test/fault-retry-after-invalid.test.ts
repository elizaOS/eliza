import { describe, expect, it } from "vitest";
import { FaultArmory } from "../server.ts";

describe("FaultArmory.arm retryAfter", () => {
  it("drops a retryAfter that cannot be a Retry-After delay", () => {
    for (const retryAfter of [-5, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      const faults = new FaultArmory();
      const rule = faults.arm({ path: "/x", status: 429, retryAfter });
      expect(rule.retryAfter).toBeUndefined();
    }
  });

  it("keeps a non-negative integer retryAfter", () => {
    const faults = new FaultArmory();
    expect(faults.arm({ path: "/x", status: 429, retryAfter: 0 }).retryAfter).toBe(0);
    expect(faults.arm({ path: "/y", status: 429, retryAfter: 30 }).retryAfter).toBe(30);
  });
});
