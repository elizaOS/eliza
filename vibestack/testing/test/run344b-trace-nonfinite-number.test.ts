import { describe, expect, it } from "vitest";
import { decodeCachedValue, encodeCachedValue, traceDigest } from "../../trace-values.ts";

describe("trace value cache numbers", () => {
  it("keeps a number that is not finite as itself", () => {
    expect(decodeCachedValue(JSON.parse(JSON.stringify(encodeCachedValue(NaN))))).toBeNaN();
    expect(decodeCachedValue(JSON.parse(JSON.stringify(encodeCachedValue(Infinity))))).toBe(Infinity);
    expect(traceDigest(NaN)).not.toBe(traceDigest(null));
    expect(Object.is(decodeCachedValue(JSON.parse(JSON.stringify(encodeCachedValue(-0)))), -0)).toBe(true);
  });
});
