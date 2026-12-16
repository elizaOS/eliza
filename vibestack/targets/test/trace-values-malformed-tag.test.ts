import { describe, expect, it } from "vitest";
import { decodeCachedValue } from "../../trace-values.ts";

describe("decodeCachedValue", () => {
  it("reads a malformed tagged value as the plain object it is, without throwing", () => {
    expect(decodeCachedValue({ $vsBigInt: "12x" })).toEqual({ $vsBigInt: "12x" });
    expect(decodeCachedValue({ $vsMap: [["a"]] })).toEqual({ $vsMap: [["a"]] });
    expect(decodeCachedValue({ $vsObj: [1, 2] })).toEqual({ $vsObj: [1, 2] });
  });
  it("still decodes well-formed tags", () => {
    expect(decodeCachedValue({ $vsBigInt: "-12" })).toBe(-12n);
    expect(decodeCachedValue({ $vsMap: [["a", 1]] })).toEqual(new Map([["a", 1]]));
  });
});
