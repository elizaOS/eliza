import { describe, expect, it } from "vitest";
import { refinedTarget, type Refinement } from "../../gen/classify.ts";

const transition = { name: "pay", params: [], guard: undefined, guardParams: [], emits: false };
const refines = (actionMap?: ReadonlyMap<string, string>): Refinement => ({
  fn: "refinesShop",
  of: { alias: "Shop", module: "shop", stateType: { kind: "const", name: "State" }, transitions: [transition] },
  actionMap,
});

describe("refined transition name padding", () => {
  it("reads the refined transition past padding on its name", () => {
    expect(refinedTarget(refines(), " pay ")).toBe(transition);
    expect(refinedTarget(refines(new Map([["checkout", " pay "]])), " checkout ")).toBe(transition);
    expect(refinedTarget(refines(), "pay")).toBe(transition);
  });
  it("still stutters and still misses an unknown padded name", () => {
    expect(refinedTarget(refines(new Map([["checkout", "  "]])), "checkout")).toBeUndefined();
    expect(refinedTarget(refines(), " ship ")).toBeUndefined();
  });
});
