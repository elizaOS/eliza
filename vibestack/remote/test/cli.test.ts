import { describe, expect, it } from "vitest";
import { largestBoat, suggestLimit } from "../cli.ts";
import type { RunRecord } from "../wire.ts";

const GB = 1024 ** 3;
const run = (outcome: RunRecord["outcome"], peakGb: number, limitGb = 8) => ({ outcome, peakBytes: peakGb * GB, limitBytes: limitGb * GB });

describe("suggestLimit", () => {
  it("is the p95 RSS peak plus 30%, in whole GB, ignoring cancelled runs", () => {
    expect(suggestLimit([run("exited", 2), run("failed", 3), run("cancelled", 20)], null)).toEqual({ gb: 4, capped: false });
    expect(suggestLimit([run("cancelled", 3)], null)).toBeNull();
  });

  it("counts an oom as a peak at its limit, whatever RSS it reached", () => {
    expect(suggestLimit([run("exited", 2), run("oom", 1, 10)], null)).toEqual({ gb: 13, capped: false });
  });

  it("never suggests more than 90% of the largest box, and says so", () => {
    expect(suggestLimit([run("oom", 15, 16)], 16 * GB)).toEqual({ gb: 14, capped: true });
    expect(suggestLimit([run("exited", 10)], 16 * GB)).toEqual({ gb: 13, capped: false });
  });
});

describe("largestBoat", () => {
  it("is the largest type the plan offers within maxType", () => {
    expect(largestBoat(["small", "default", "large"])?.type).toBe("large");
    expect(largestBoat(["small", "default", "large", "xlarge"], "default")?.type).toBe("default");
    expect(largestBoat([], "large")).toBeNull();
  });
});
