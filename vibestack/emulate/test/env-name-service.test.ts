import { describe, expect, it } from "vitest";
import { envNameForService } from "../cli.ts";

describe("envNameForService", () => {
  it("always returns a valid environment variable name", () => {
    expect(envNameForService("stripe")).toBe("STRIPE_BASE_URL");
    expect(envNameForService("123pay")).toBe("_123PAY_BASE_URL");
    expect(envNameForService("-stripe-")).toBe("STRIPE_BASE_URL");
    expect(envNameForService("!!!")).toBe("SERVICE_BASE_URL");
    for (const s of ["123pay", "-stripe-", "!!!"]) {
      expect(envNameForService(s)).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    }
  });
});
