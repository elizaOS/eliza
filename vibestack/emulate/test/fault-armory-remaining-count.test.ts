import { describe, expect, it } from "vitest";
import { FaultArmory } from "../server.ts";

describe("FaultArmory remaining count", () => {
  it("arms no fault for a fraction of a request or a non-finite count", () => {
    const faults = new FaultArmory();
    expect(faults.arm({ path: "/a", status: 503, remaining: 0.5 }).remaining).toBe(0);
    expect(faults.arm({ path: "/b", status: 503, remaining: Number.NaN }).remaining).toBe(0);
    expect(faults.arm({ path: "/c", status: 503, remaining: Number.POSITIVE_INFINITY }).remaining).toBe(0);
    expect(faults.list()).toEqual([]);
    expect(faults.consume("GET", "/a")).toBeUndefined();
  });

  it("floors a fractional count above one", () => {
    const faults = new FaultArmory();
    expect(faults.arm({ path: "/a", status: 503, remaining: 2.9 }).remaining).toBe(2);
    expect(faults.consume("GET", "/a")?.remaining).toBe(1);
    expect(faults.consume("GET", "/a")?.remaining).toBe(0);
    expect(faults.consume("GET", "/a")).toBeUndefined();
  });
});
