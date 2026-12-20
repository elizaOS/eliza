import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

const frame = (detail: unknown) => JSON.stringify({ n: 1, t: "phase", phase: "setup", detail });

describe("wire phase", () => {
  it("names no step the frame does not describe", () => {
    expect(decodeFromBox(frame("npm install"))).toMatchObject({ frame: { t: "phase", phase: "setup", detail: "npm install" } });
    for (const detail of ["", "   ", 42, null]) {
      expect(() => decodeFromBox(frame(detail))).toThrow(/unexpected frame from box: phase/);
    }
  });
});
