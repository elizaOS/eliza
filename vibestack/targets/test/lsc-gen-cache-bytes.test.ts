import { describe, expect, it } from "vitest";
import { getGenCached, putGenCached } from "../../lsc-worker.ts";

describe("lsc generated-text cache", () => {
  it("counts bytes, not characters, against the cache cap", () => {
    // 8 MiB + 1 two-byte characters: under the 16 MiB cap in characters, over it in bytes.
    putGenCached("s210-oversize", "é".repeat(8 * 1024 * 1024 + 1));
    expect(getGenCached("s210-oversize")).toBeUndefined();
    putGenCached("s210-small", "é".repeat(8));
    expect(getGenCached("s210-small")).toBe("é".repeat(8));
  });
});
