import { describe, expect, it } from "vitest";
import { shouldSkipVersionCheck } from "../../version-check.ts";

describe("version check skip switch", () => {
  it("skips however the switch is spelled", () => {
    expect(shouldSkipVersionCheck({ VIBESTACK_SKIP_VERSION_CHECK: "true" })).toBe(true);
    expect(shouldSkipVersionCheck({ VIBESTACK_OFFLINE: "yes" })).toBe(true);
    expect(shouldSkipVersionCheck({ VIBESTACK_OFFLINE: "0" })).toBe(false);
    expect(shouldSkipVersionCheck({ VIBESTACK_OFFLINE: "yes\u200b" })).toBe(true);
    expect(shouldSkipVersionCheck({ VIBESTACK_SKIP_VERSION_CHECK: "\u200btrue" })).toBe(true);
  });
});
