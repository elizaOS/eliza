import { describe, expect, it } from "vitest";
import { stallCpuMs } from "../../remote/job.ts";

describe("stallCpuMs", () => {
  it("asks no CPU of a stall window that is not a number of milliseconds", () => {
    expect(stallCpuMs(100_000)).toBe(2000);
    expect(stallCpuMs(10)).toBe(1000);
    expect(stallCpuMs(Number.NaN)).toBe(1000);
    expect(stallCpuMs(Number.POSITIVE_INFINITY)).toBe(1000);
  });
});
