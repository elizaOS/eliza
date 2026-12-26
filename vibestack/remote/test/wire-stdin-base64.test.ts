import { describe, expect, it } from "vitest";
import { decodeToBox } from "../wire.ts";

const frame = (data: unknown) => JSON.stringify({ n: 1, t: "stdin", data });

describe("wire stdin", () => {
  it("feeds the command no bytes the frame did not carry whole", () => {
    for (const data of ["aGVsbG8=", "aGk=", ""]) {
      expect(decodeToBox(frame(data))).toEqual({ n: 1, frame: { t: "stdin", data } });
    }
    for (const data of ["aGVsbG8", "aGVs bG8=", "aGVsbG8!", "====", "YQ==YQ=="]) {
      expect(() => decodeToBox(frame(data))).toThrow(/unexpected frame/);
    }
  });
});
