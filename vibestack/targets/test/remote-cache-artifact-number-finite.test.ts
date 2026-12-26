import { describe, expect, it } from "vitest";
import { cachedArtifactNumber } from "../../remote-cache.ts";

describe("cached artifact number finite guard", () => {
  it("keeps a finite non-negative header value", () => {
    expect(cachedArtifactNumber("4096")).toBe(4096);
    expect(cachedArtifactNumber("0")).toBe(0);
    expect(cachedArtifactNumber(null)).toBe(0);
    expect(cachedArtifactNumber(undefined)).toBe(0);
  });
  it("reads a malformed header as 0, never NaN", () => {
    expect(cachedArtifactNumber("abc")).toBe(0);
    expect(cachedArtifactNumber("Infinity")).toBe(0);
    expect(cachedArtifactNumber("-5")).toBe(0);
  });
});
