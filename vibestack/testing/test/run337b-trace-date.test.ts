import { describe, expect, it } from "vitest";
import { decodeCachedValue, encodeCachedValue } from "../../trace-values.ts";

describe("trace value dates", () => {
  it("keeps a date through the cache", () => {
    const at = new Date(1234);
    expect(decodeCachedValue(encodeCachedValue({ at }))).toEqual({ at });
    expect(decodeCachedValue(encodeCachedValue({ $vsDate: 0 }))).toEqual({ $vsDate: 0 });
  });
});
