import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (detail: unknown) => JSON.stringify({ t: "gone", why: "stopped", detail });

describe("wire gone", () => {
  it("forgets a stopped job for no reason the frame did not give", () => {
    expect(decodeFromBox(frame("cancelled by `vibestack-remote cancel`"))).toMatchObject({ t: "gone", why: "stopped" });
    for (const detail of ["", "   ", 42]) {
      expect(() => decodeFromBox(frame(detail))).toThrow(/bad gone/);
    }
  });
});
