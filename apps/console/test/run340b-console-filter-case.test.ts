import { expect, test } from "vitest";
import { reportMatchesFilter } from "../src/Console.tsx";

test("the change log filters however the filter is cased", () => {
  expect(reportMatchesFilter("Gateway", "gateway")).toBe(true);
  expect(reportMatchesFilter("Gateway", "mail")).toBe(false);
});
