import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (message: unknown) => JSON.stringify({ n: 1, t: "fatal", message });

describe("wire fatal", () => {
  it("fails for no reason the frame did not give", () => {
    expect(decodeFromBox(frame("box crashed"))).toMatchObject({ frame: { t: "fatal", message: "box crashed" } });
    for (const message of ["", "   ", 42, null]) {
      expect(() => decodeFromBox(frame(message))).toThrow(/unexpected frame from box: fatal/);
    }
  });
});
