import { describe, expect, it } from "vitest";
import { FaultArmory } from "../server.ts";

describe("FaultArmory star namespace", () => {
  it("arms a fault for every namespace when the namespace is *", () => {
    const faults = new FaultArmory();
    const rule = faults.arm({ path: "/x", namespace: "*", status: 503 });
    expect(rule.namespace).toBeUndefined();
    expect(faults.consume("GET", "/x", "default")?.status).toBe(503);
  });
});
