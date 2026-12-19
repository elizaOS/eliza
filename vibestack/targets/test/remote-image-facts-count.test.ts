import { describe, expect, it } from "vitest";
import { imageOf } from "../../remote/image.ts";

describe("imageOf spec result count", () => {
  it("reads no count that is not a whole number of results", () => {
    const machine = (specResults: number) => ({
      providers: { boat: { kind: "boat", templates: { repo: "img" }, templateFacts: { repo: { name: "img", savedAt: "2026-12-17T00:00:00.000Z", setup: "", provision: "", node: "22.0.0", specResults, depot: "/depot" } } } },
    });
    expect(imageOf(machine(7) as never, "boat", "repo")?.specResults).toBe(7);
    expect(imageOf(machine(1.5) as never, "boat", "repo")?.specResults).toBe(0);
    expect(imageOf(machine(-2) as never, "boat", "repo")?.specResults).toBe(0);
  });
});
