import { describe, expect, it } from "vitest";
import { boundedJsonBody, boundedJsonBodyLimit } from "../../alchemy.ts";

describe("bounded JSON body limit", () => {
  it("falls back on a non-finite cap", () => {
    expect(boundedJsonBodyLimit(1024)).toBe(1024);
    expect(boundedJsonBodyLimit(1024.9)).toBe(1024);
    expect(boundedJsonBodyLimit(0)).toBe(1);
    expect(boundedJsonBodyLimit(Number.NaN)).toBe(64 * 1024);
    expect(boundedJsonBodyLimit(Number.POSITIVE_INFINITY)).toBe(64 * 1024);
    expect(boundedJsonBodyLimit(Number.NEGATIVE_INFINITY)).toBe(64 * 1024);
  });

  it("still rejects an oversized body when the cap is NaN", async () => {
    const request = new Request("https://example.invalid/", {
      method: "POST",
      body: JSON.stringify({ data: "x".repeat(70 * 1024) }),
    });
    const result = await boundedJsonBody(request, Number.NaN);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(413);
  });
});
