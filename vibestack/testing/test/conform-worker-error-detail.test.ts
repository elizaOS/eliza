import { expect, test } from "vitest";
import { errorDetail } from "../../conform-worker.ts";

test("a long string error detail is capped like other details", () => {
  expect(errorDetail("x".repeat(500))).toBe(`${"x".repeat(157)}...`);
  expect(errorDetail("short")).toBe("short");
});
