import { describe, expect, it } from "vitest";
import { FaultArmory } from "../server.ts";

describe("FaultArmory padded method", () => {
  it("matches a method spelled with surrounding whitespace", () => {
    const faults = new FaultArmory();
    faults.arm({ path: "/x", method: " get ", status: 503 });
    expect(faults.consume("GET", "/x", "default")?.status).toBe(503);
  });

  it("treats a blank method as matching every method", () => {
    const faults = new FaultArmory();
    const rule = faults.arm({ path: "/x", method: " ", status: 503 });
    expect(rule.method).toBeUndefined();
    expect(faults.consume("POST", "/x", "default")?.status).toBe(503);
  });
});
