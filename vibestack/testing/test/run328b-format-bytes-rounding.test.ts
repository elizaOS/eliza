import { describe, expect, it } from "vitest";
import { formatBytes } from "../../worktrees.ts";

describe("formatBytes", () => {
  it("shows no size as 1024 of its unit", () => {
    expect(formatBytes(1048575)).toBe("1.0 MB");
    expect(formatBytes(1073741823)).toBe("1.0 GB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(512)).toBe("512 B");
  });
});
