import { describe, expect, it } from "vitest";
import { findKey } from "../boat.ts";

describe("findKey", () => {
  it("names no value an object does not itself hold", () => {
    expect(findKey({ error: undefined, nested: { error: "boom" } }, "error")).toBe("boom");
    expect(findKey({ error: null, nested: { error: "boom" } }, "error")).toBe("boom");
    expect(findKey({}, "toString")).toBeUndefined();
    expect(findKey({ nested: {} }, "constructor")).toBeUndefined();
    expect(findKey({ error: "top", nested: { error: "deep" } }, "error")).toBe("top");
    expect(findKey({ available: false }, "available")).toBe(false);
  });
});
