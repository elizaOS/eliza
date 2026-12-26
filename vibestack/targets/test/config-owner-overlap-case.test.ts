import { describe, expect, it } from "vitest";
import { assertNoOwnerOverlap } from "../../config.ts";

describe("assertNoOwnerOverlap", () => {
  it("refuses owner directories that differ only by case", () => {
    expect(() => assertNoOwnerOverlap([
      { area: "app", dir: "Apps/Foo", origin: "config" },
      { area: "web", dir: "apps/foo", origin: "config" },
    ])).toThrow(/more than one/);
    expect(() => assertNoOwnerOverlap([
      { area: "app", dir: "Apps", origin: "config" },
      { area: "web", dir: "apps/web", origin: "config" },
    ])).toThrow(/overlapping/);
    expect(() => assertNoOwnerOverlap([
      { area: "app", dir: "apps/foo", origin: "config" },
      { area: "web", dir: "apps/bar", origin: "config" },
    ])).not.toThrow();
  });
});
