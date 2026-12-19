import { describe, expect, it } from "vitest";
import { shardCount, simulationBudget } from "../../simulate.ts";

describe("simulation budget finite guards", () => {
  it("falls back on a non-finite or non-positive budget", () => {
    expect(simulationBudget(2000, 10000)).toBe(2000);
    expect(simulationBudget(2.9, 10000)).toBe(2);
    expect(simulationBudget(Number.NaN, 10000)).toBe(10000);
    expect(simulationBudget(Number.POSITIVE_INFINITY, 20)).toBe(20);
    expect(simulationBudget(0, 20)).toBe(20);
    expect(simulationBudget(-5, 20)).toBe(20);
  });

  it("never shards into zero or NaN runs", () => {
    expect(shardCount(500, true)).toBe(1);
    expect(shardCount(2500, true)).toBe(2);
    expect(shardCount(99999, true)).toBe(4);
    expect(shardCount(99999, false)).toBe(1);
    expect(shardCount(Number.NaN, true)).toBe(4);
    expect(shardCount(Number.POSITIVE_INFINITY, true)).toBe(4);
    expect(shardCount(-1000, true)).toBe(4);
  });
});
