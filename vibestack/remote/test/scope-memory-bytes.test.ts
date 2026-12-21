import { describe, expect, it } from "vitest";
import { scopeMemory } from "../box.ts";

describe("scope memory accounting", () => {
  it("records no negative or unbounded peak from corrupt accounting", () => {
    expect(scopeMemory("-100", "oom_kill 1\n", "-50")).toEqual({ peak: 0, swapped: 0, oomKills: 1, limitHits: 0, maxHits: 0 });
    expect(scopeMemory("1e999", "")).toEqual({ peak: 0, swapped: 0, oomKills: 0, limitHits: 0, maxHits: 0 });
    expect(scopeMemory("100", "max 2\n", "50")).toEqual({ peak: 150, swapped: 50, oomKills: 0, limitHits: 0, maxHits: 2 });
  });
});
