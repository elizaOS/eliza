import { describe, expect, it } from "vitest";
import { debt, saveDue } from "../../remote/image.ts";

const now = Date.parse("2026-12-17T00:00:00Z");
const box = { node: "22.0.0", setup: "s", provision: "p", specResults: 10, depot: "/home/u/.vibestack-depot" };
const image = (savedAt: string) => ({ ...box, name: "vs-x-1", savedAt });

describe("image saved in the future", () => {
  it("is stale unknown and due, not fresh until that date", () => {
    const future = image(new Date(now + 30 * 24 * 3_600_000).toISOString());
    expect(debt(future, box, now)).toEqual({ kind: "stale", why: "unknown" });
    expect(saveDue(future, box, now, "/home/u")).toBe("unknown");
  });
  it("keeps a recent save fresh and an old one stale by age", () => {
    expect(debt(image(new Date(now - 3_600_000).toISOString()), box, now)).toEqual({ kind: "fresh" });
    expect(debt(image(new Date(now - 4 * 24 * 3_600_000).toISOString()), box, now)).toEqual({ kind: "stale", why: "age" });
  });
});
