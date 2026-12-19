import { describe, expect, it } from "vitest";
import { atMost } from "../../upgrade.ts";

describe("atMost", () => {
  it("reads an uppercase V prefix as a version prefix", () => {
    expect(atMost("V0.3.0", [0, 3, 0])).toBe(true);
    expect(atMost("V0.2.9", [0, 3, 0])).toBe(true);
    expect(atMost("V0.3.1", [0, 3, 0])).toBe(false);
    expect(atMost("v0.3.0", [0, 3, 0])).toBe(true);
    expect(atMost("0.4.0", [0, 3, 0])).toBe(false);
  });
});
