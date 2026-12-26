import { describe, expect, it } from "@effect/vitest";
import { decodeIrBigInts, encodeIrBigInts } from "../../units.ts";

describe("IR bigint tag escaping", () => {
  it("keeps a plain object holding only the tag key a plain object", () => {
    expect(decodeIrBigInts(encodeIrBigInts({ "#vb_bigint": "5" }))).toEqual({ "#vb_bigint": "5" });
    expect(decodeIrBigInts(encodeIrBigInts({ "#vb_obj": { a: 1 } }))).toEqual({ "#vb_obj": { a: 1 } });
  });

  it("still round-trips real bigints, nested", () => {
    expect(decodeIrBigInts(encodeIrBigInts({ n: [5n, -7n] }))).toEqual({ n: [5n, -7n] });
  });

  it("reads a malformed tag as the plain object it is, without throwing", () => {
    expect(decodeIrBigInts({ "#vb_bigint": "soon" })).toEqual({ "#vb_bigint": "soon" });
  });
});
