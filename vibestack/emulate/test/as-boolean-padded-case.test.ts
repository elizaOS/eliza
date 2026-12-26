import { expect, test } from "vitest";
import { asBoolean } from "../server.ts";

test("asBoolean trims and lower-cases string booleans", () => {
  expect(asBoolean(" true ")).toBe(true);
  expect(asBoolean("TRUE")).toBe(true);
  expect(asBoolean(" False ")).toBe(false);
  expect(asBoolean(" 1 ")).toBe(true);
  expect(asBoolean(" 0 ")).toBe(false);
  expect(asBoolean("yes")).toBeUndefined();
});
