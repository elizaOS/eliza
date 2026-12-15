import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

describe("box port frames", () => {
  it("refuses a port past the ports there are", () => {
    expect(() => decodeFromBox(JSON.stringify({ n: 1, t: "port", port: 65536, open: true }))).toThrow();
    expect(decodeFromBox(JSON.stringify({ n: 1, t: "port", port: 443, open: true }))).toEqual({ n: 1, frame: { t: "port", port: 443, open: true } });
  });
});
