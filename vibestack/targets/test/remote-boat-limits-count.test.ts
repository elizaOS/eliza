import { describe, expect, it } from "vitest";
import { parseBoatLimits } from "../../remote/boat.ts";

describe("parseBoatLimits counts", () => {
  it("reads no sandbox count that is not whole", () => {
    expect(parseBoatLimits({ activeSandboxes: 2, maxActiveSandboxes: 5 }).activeSandboxes).toBe(2);
    expect(parseBoatLimits({ activeSandboxes: 1.5 }).activeSandboxes).toBeNull();
    expect(parseBoatLimits({ activeSandboxes: -1 }).activeSandboxes).toBeNull();
    expect(parseBoatLimits({ maxActiveSandboxes: -1, currentLimits: { activeSandboxes: 4 } }).maxActiveSandboxes).toBe(4);
    expect(parseBoatLimits({ creditBalanceHours: 2.5 }).remainingHours).toBe(2.5);
    expect(parseBoatLimits({ creditBalanceHours: Number.POSITIVE_INFINITY, planIncluded: { vmHoursRemaining: 3 } }).remainingHours).toBe(3);
  });
});
