import { describe, expect, it } from "vitest";
import { sharedCacheOf } from "../machine.ts";

describe("sharedCacheOf", () => {
  it("treats only an absent grant as the default, not an empty object", () => {
    expect(sharedCacheOf(undefined, "remote.json")).toEqual({});
    expect(sharedCacheOf({ spec: "off" }, "remote.json")).toEqual({ sharedCache: { spec: "off" } });
    expect(() => sharedCacheOf({}, "remote.json")).toThrow(/sharedCache must be/);
  });
});
