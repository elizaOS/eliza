import { describe, expect, it } from "vitest";
import { validateOwnerDir } from "../../config.ts";

describe("validateOwnerDir", () => {
  it("refuses a reserved owner root however it is cased", () => {
    expect(() => validateOwnerDir("Gen", "owners.app", "config")).toThrow(/reserved/);
    expect(() => validateOwnerDir("NODE_MODULES/pkg", "owners.app", "config")).toThrow(/reserved/);
    expect(validateOwnerDir("general", "owners.app", "config")).toBe("general");
    expect(validateOwnerDir("apps/gen", "owners.app", "config")).toBe("apps/gen");
  });
});
