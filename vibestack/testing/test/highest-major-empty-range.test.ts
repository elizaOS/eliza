import { describe, expect, it } from "vitest";
import { highestMajor } from "../../doctor.ts";

describe("highestMajor", () => {
  it("gives an empty range no highest major", () => {
    expect(highestMajor("<0.0.0")).toBeUndefined();
    expect(highestMajor("<0")).toBeUndefined();
  });
  it("still bounds real ranges, prerelease upper bounds included", () => {
    expect(highestMajor("<1.0.0-alpha")).toBe(0);
    expect(highestMajor("<2.0.0-alpha")).toBe(1);
    expect(highestMajor("<=2.0.0-alpha")).toBe(2);
  });
});
