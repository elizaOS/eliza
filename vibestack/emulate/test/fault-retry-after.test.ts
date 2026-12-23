import { expect, test } from "vitest";
import { FaultArmory } from "../server.ts";

test("arming a fault rejects a retryAfter that is not a non-negative integer", () => {
  const armory = new FaultArmory();
  for (const retryAfter of [-5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => armory.arm({ path: "/v1/chat", status: 429, retryAfter })).toThrow(
      /Invalid fault retryAfter/,
    );
  }
  expect(armory.list()).toEqual([]);
  expect(armory.arm({ path: "/v1/chat", status: 429, retryAfter: 0 }).retryAfter).toBe(0);
  expect(armory.arm({ path: "/v1/chat", status: 429, retryAfter: 3 }).retryAfter).toBe(3);
});
