import { expect, test } from "vitest";
import { FaultArmory } from "../server.ts";

test("FaultArmory trims a padded fault path and treats blank as wildcard", () => {
  const faults = new FaultArmory();
  faults.arm({ path: " /api/x ", status: 503 });
  expect(faults.consume("GET", "/api/x")?.status).toBe(503);
  faults.arm({ path: "   ", status: 429 });
  expect(faults.consume("GET", "/anything")?.status).toBe(429);
});
