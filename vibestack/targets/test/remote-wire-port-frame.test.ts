import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../../remote/wire.ts";

describe("port frames", () => {
  it("refuses a port frame naming no port", () => {
    const frame = (port: number) => JSON.stringify({ n: 1, t: "port", port, open: true });
    expect(() => decodeFromBox(frame(0))).toThrow("unexpected frame from box: port");
    expect(() => decodeFromBox(frame(-1))).toThrow("unexpected frame from box: port");
    expect(() => decodeFromBox(frame(65536))).toThrow("unexpected frame from box: port");
    expect(decodeFromBox(frame(5173))).toEqual({ n: 1, frame: { t: "port", port: 5173, open: true } });
    expect(decodeFromBox(frame(65535))).toEqual({ n: 1, frame: { t: "port", port: 65535, open: true } });
  });
});
