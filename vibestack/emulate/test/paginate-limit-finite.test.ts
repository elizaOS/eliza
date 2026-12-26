import { describe, expect, it } from "vitest";
import { boundedPaginateLimit, paginateSlice } from "../server.ts";

describe("bounded paginate limit", () => {
  it("falls back on a non-finite limit", () => {
    expect(boundedPaginateLimit(10)).toBe(10);
    expect(boundedPaginateLimit(10.9)).toBe(10);
    expect(boundedPaginateLimit(0)).toBe(1);
    expect(boundedPaginateLimit(999)).toBe(200);
    expect(boundedPaginateLimit(Number.NaN)).toBe(50);
    expect(boundedPaginateLimit(Number.POSITIVE_INFINITY)).toBe(50);
  });

  it("still pages forward when the limit is NaN", () => {
    const items = Array.from({ length: 60 }, (_, i) => i);
    const page = paginateSlice(items, undefined, Number.NaN);
    expect(page.items).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).not.toBe("");
  });
});
