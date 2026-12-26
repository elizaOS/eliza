import { describe, expect, it } from "vitest";
import { platformClass } from "../packs.ts";

describe("platformClass", () => {
  it("classes the same Node alike however its version was written down", () => {
    const exact = platformClass("22.14.0");
    expect(platformClass("v22.14.0")).toBe(exact);
    expect(platformClass(" v22.14.0")).toBe(exact);
    expect(platformClass("V22.14.0")).toBe(exact);
    expect(platformClass("22.14.0\n")).toBe(exact);
    expect(platformClass("22.14.1")).not.toBe(exact);
  });
});
