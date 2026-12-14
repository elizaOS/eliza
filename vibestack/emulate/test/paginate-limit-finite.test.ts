import { describe, expect, it } from "vitest";
import { paginateSlice } from "../server.ts";

describe("paginateSlice", () => {
  it("pages by a limit that can hold", () => {
    expect(paginateSlice([1, 2, 3], undefined, Number.NaN)).toEqual({ items: [1, 2, 3], nextCursor: "", hasMore: false });
    expect(paginateSlice([1, 2, 3], undefined, 1.5).items).toEqual([1]);
    expect(paginateSlice([1, 2, 3], undefined, 2).hasMore).toBe(true);
    expect(paginateSlice([1, 2, 3], undefined, Number.NEGATIVE_INFINITY).items).toEqual([1]);
    expect(paginateSlice([1, 2, 3], undefined, Number.POSITIVE_INFINITY).items).toEqual([1, 2, 3]);
  });
});
