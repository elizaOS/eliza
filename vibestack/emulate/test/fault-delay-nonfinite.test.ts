import { describe, expect, it } from "vitest";
import { FaultArmory } from "../server.ts";

describe("FaultArmory delayMs", () => {
  it("drops a non-finite delay instead of arming a timer that fires at once", () => {
    const faults = new FaultArmory();
    expect(faults.arm({ path: "/a", status: 503, delayMs: Number.POSITIVE_INFINITY }).delayMs).toBeUndefined();
    expect(faults.arm({ path: "/b", status: 503, delayMs: Number.NaN }).delayMs).toBeUndefined();
  });

  it("keeps a finite positive delay", () => {
    const faults = new FaultArmory();
    expect(faults.arm({ path: "/a", status: 503, delayMs: 250 }).delayMs).toBe(250);
  });
});
