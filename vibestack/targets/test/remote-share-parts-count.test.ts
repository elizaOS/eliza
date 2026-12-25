import { describe, expect, it } from "vitest";
import { shareParts } from "../../remote/packs.ts";

const none = { pulled: 0, pulledBytes: 0, landed: 0, pushed: 0, pushedBytes: 0, merged: 0, rejected: 0, trouble: null };

describe("shareParts", () => {
  it("says no shared pack count that is not whole", () => {
    expect(shareParts({ ...none, pulled: 2, pulledBytes: 1_500_000, landed: 3 })).toEqual(["pulled 2 pack(s) (1.5 MB, 3 new results)"]);
    expect(shareParts({ ...none, pulled: Number.POSITIVE_INFINITY, pushed: 1.5, merged: -1, rejected: Number.NaN })).toEqual([]);
    expect(shareParts({ ...none, pushed: 1, pushedBytes: Number.NaN })).toEqual(["pushed 1 pack(s) (0.0 MB)"]);
  });
});
