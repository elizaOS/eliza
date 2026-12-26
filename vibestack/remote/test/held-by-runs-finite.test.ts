import { describe, expect, it } from "vitest";
import { heldByRuns } from "../project.ts";

describe("heldByRuns", () => {
  it("counts no holding a reservation does not name as a finite size", () => {
    expect(heldByRuns([{ reserved: Number.NaN, holds: 5 }], 0)).toBe(5);
    expect(heldByRuns([{ reserved: 3, holds: Number.POSITIVE_INFINITY }], Number.NaN)).toBe(3);
    expect(heldByRuns([{ reserved: -2, holds: -1 }], -10)).toBe(0);
    expect(heldByRuns([{ reserved: 3, holds: 7 }], 4)).toBe(7);
  });
});
