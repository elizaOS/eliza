import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (t: string, data: unknown) => JSON.stringify({ n: 1, t, data });

describe("wire output", () => {
  it("shows the client no bytes the frame did not carry whole", () => {
    for (const t of ["out", "err"]) {
      for (const data of ["aGVsbG8=", "aGk=", ""]) {
        expect(decodeFromBox(frame(t, data))).toEqual({ n: 1, frame: { t, data } });
      }
      for (const data of ["aGVsbG8", "aGVs bG8=", "aGVsbG8!", "====", "YQ==YQ==", 42, null]) {
        expect(() => decodeFromBox(frame(t, data))).toThrow(/unexpected frame from box/);
      }
    }
  });
});
