import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../../remote/wire.ts";

describe("wire port", () => {
  it("hears no box port outside the ports there are", () => {
    expect(() => decodeFromBox(JSON.stringify({ n: 1, t: "port", port: 70000, open: true }))).toThrow();
    expect(() => decodeFromBox(JSON.stringify({ n: 1, t: "port", port: -1, open: true }))).toThrow();
    expect(decodeFromBox(JSON.stringify({ n: 1, t: "port", port: 443, open: true }))).toEqual({ n: 1, frame: { t: "port", port: 443, open: true } });
  });
});
