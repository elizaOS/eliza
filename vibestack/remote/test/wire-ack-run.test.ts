import { describe, expect, it } from "vitest";
import { decodeFromBox } from "../wire.ts";

describe("wire ack run", () => {
  it("names no run an attached frame would not name", () => {
    expect(decodeFromBox(JSON.stringify({ t: "ack", n: 3, run: "abc123-def" }))).toEqual({ t: "ack", n: 3, run: "abc123-def" });
    expect(decodeFromBox(JSON.stringify({ t: "ack", n: 3 }))).toEqual({ t: "ack", n: 3 });
    for (const run of ["../../etc", "a/b", "", "-x"]) {
      expect(() => decodeFromBox(JSON.stringify({ t: "ack", n: 3, run }))).toThrow(/bad ack/);
    }
  });
});
