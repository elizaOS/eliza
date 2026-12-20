import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (detail: unknown) => JSON.stringify({ t: "down", detail });

describe("wire down", () => {
  it("shuts down for no reason the frame did not give", () => {
    expect(decodeFromBox(frame("the box is shutting down: its user services are gone"))).toMatchObject({ t: "down" });
    for (const detail of ["", "   ", "\t\n", 42, null]) {
      expect(() => decodeFromBox(frame(detail))).toThrow(/bad down/);
    }
  });
});
