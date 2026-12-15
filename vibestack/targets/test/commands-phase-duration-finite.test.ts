import { describe, expect, it } from "vitest";
import { phaseDurationMs } from "../../commands.ts";

describe("phaseDurationMs finite guard", () => {
  it("measures a finite phase as before", () => {
    expect(phaseDurationMs(1000, 2500)).toBe(1500);
    expect(phaseDurationMs(2500, 1000)).toBe(0);
  });
  it("gives no duration for a non-finite reading", () => {
    expect(phaseDurationMs(Number.NaN, 1000)).toBeUndefined();
    expect(phaseDurationMs(1000, Number.NaN)).toBeUndefined();
    expect(phaseDurationMs(1000, Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
