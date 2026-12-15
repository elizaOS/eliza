import { describe, expect, it } from "vitest";
import { formatWorktreeAge } from "../../worktrees.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("formatWorktreeAge finite guard", () => {
  it("formats finite ages as before", () => {
    expect(formatWorktreeAge(0)).toBe("0h");
    expect(formatWorktreeAge(5 * HOUR)).toBe("5h");
    expect(formatWorktreeAge(3 * DAY)).toBe("3d");
  });
  it("formats a non-finite or negative age as 0h", () => {
    expect(formatWorktreeAge(Number.NaN)).toBe("0h");
    expect(formatWorktreeAge(Number.POSITIVE_INFINITY)).toBe("0h");
    expect(formatWorktreeAge(-5 * HOUR)).toBe("0h");
  });
});
