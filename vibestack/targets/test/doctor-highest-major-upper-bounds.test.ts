import { describe, expect, it } from "vitest";
import { highestMajor } from "../../doctor.ts";

describe("highestMajor upper bounds", () => {
  it("reads a single upper bound as before", () => {
    expect(highestMajor(">=1.0.0 <5.0.0")).toBe(4);
    expect(highestMajor("^3.0.0")).toBe(3);
  });
  it("lets the tightest of several upper bounds win, in either order", () => {
    expect(highestMajor(">=1.0.0 <5.0.0 <3.0.0")).toBe(2);
    expect(highestMajor(">=1.0.0 <3.0.0 <5.0.0")).toBe(2);
    expect(highestMajor(">=1.0.0 <=4.2.0 <=2.0.0")).toBe(2);
  });
});
