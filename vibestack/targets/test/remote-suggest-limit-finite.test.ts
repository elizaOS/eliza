import { describe, expect, it } from "vitest";
import { suggestLimit } from "../../remote/cli.ts";

const GB = 1024 ** 3;

describe("suggestLimit", () => {
  it("suggests no memory limit from a peak that is not finite", () => {
    expect(suggestLimit([{ outcome: "exited", peakBytes: Number.POSITIVE_INFINITY, limitBytes: 8 * GB }], null)).toBeNull();
    expect(suggestLimit([{ outcome: "oom", peakBytes: GB, limitBytes: Number.POSITIVE_INFINITY }], null)).toBeNull();
    expect(suggestLimit([
      { outcome: "exited", peakBytes: 2 * GB, swapPeakBytes: Number.POSITIVE_INFINITY, limitBytes: 8 * GB },
      { outcome: "exited", peakBytes: 2 * GB, limitBytes: 8 * GB },
    ], null)).toEqual({ gb: 3, capped: false });
    expect(suggestLimit([{ outcome: "exited", peakBytes: 10 * GB, limitBytes: 16 * GB }], -16 * GB)).toEqual({ gb: 13, capped: false });
    expect(suggestLimit([{ outcome: "exited", peakBytes: 10 * GB, limitBytes: 16 * GB }], 16 * GB)).toEqual({ gb: 13, capped: false });
  });
});
