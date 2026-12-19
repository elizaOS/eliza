import { describe, expect, it } from "vitest";
import { boundedPropertyRuns, boundedPropertyTraceLength } from "../plain-properties.ts";

describe("bounded property runs", () => {
  it("falls back on non-finite runs and trace length", () => {
    expect(boundedPropertyRuns(undefined, 200)).toBe(200);
    expect(boundedPropertyRuns(50, 200)).toBe(50);
    expect(boundedPropertyRuns(50.9, 200)).toBe(50);
    expect(boundedPropertyRuns(0, 200)).toBe(1);
    expect(boundedPropertyRuns(Number.NaN, 200)).toBe(200);
    expect(boundedPropertyRuns(Number.POSITIVE_INFINITY, 200)).toBe(200);
    expect(boundedPropertyTraceLength(undefined)).toBe(25);
    expect(boundedPropertyTraceLength(10.9)).toBe(10);
    expect(boundedPropertyTraceLength(0)).toBe(1);
    expect(boundedPropertyTraceLength(Number.NaN)).toBe(25);
    expect(boundedPropertyTraceLength(Number.POSITIVE_INFINITY)).toBe(25);
  });
});
