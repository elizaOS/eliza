import { describe, expect, it } from "vitest";
import { formatBytes } from "../../worktrees.ts";

describe("formatBytes finite guard", () => {
  it("formats finite sizes as before", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
  });
  it("formats non-finite or negative sizes as 0 B", () => {
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
  });
});
