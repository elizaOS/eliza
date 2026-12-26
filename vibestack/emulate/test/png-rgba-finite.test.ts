import { describe, expect, it } from "vitest";
import { createPngFixture } from "../fixtures.ts";

describe("createPngFixture rgba finite guard", () => {
  it("rejects a non-finite channel instead of silently writing 0 or 255", () => {
    expect(() => createPngFixture({ rgba: [Number.NaN, 0, 0, 255] })).toThrow(/rgba channels must be finite/);
    expect(() => createPngFixture({ rgba: [0, Number.POSITIVE_INFINITY, 0, 255] })).toThrow(/rgba channels must be finite/);
  });

  it("still clamps finite out-of-range channels", () => {
    const png = createPngFixture({ width: 1, height: 1, rgba: [300, -5, 128, 255] });
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(createPngFixture().length).toBeGreaterThan(0);
  });
});
