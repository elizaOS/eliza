import { expect, test } from "vitest";
import { FaultArmory } from "../server.ts";

test("FaultArmory matches a fault armed with a padded method and namespace filters", () => {
  const faults = new FaultArmory();
  const armed = faults.arm({ method: " get ", path: "/x", namespace: "ns1", status: 503 });
  expect(armed.method).toBe("GET");
  expect(faults.list(" ns1 ")).toHaveLength(1);
  expect(faults.consume("GET", "/x", "ns1")?.status).toBe(503);
  faults.arm({ method: "GET", path: "/y", namespace: "ns1", status: 500 });
  faults.clear(" ns1 ");
  expect(faults.list()).toHaveLength(0);
});
