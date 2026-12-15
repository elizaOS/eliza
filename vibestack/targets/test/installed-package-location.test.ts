import { describe, expect, it } from "vitest";
import { packageLocation } from "../../installed.ts";

describe("packageLocation", () => {
  it("returns the candidate when it cannot be resolved to a real path", () => {
    const exists = (file: string) => file === "/proj/node_modules/pkg/package.json";
    expect(packageLocation("pkg", "/proj/src", exists)).toBe("/proj/node_modules/pkg");
  });
  it("still returns undefined when no package.json is found", () => {
    expect(packageLocation("pkg", "/proj/src", () => false)).toBeUndefined();
  });
});
