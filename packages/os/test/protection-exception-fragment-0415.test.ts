import { expect, it } from "vitest";
import { exceptionRule } from "../browser/protection/policy.mjs";

it("matches a temporary exception for an address that carried a fragment", () => {
  const rule = exceptionRule("https://example.test/page?next=1#section", 7);
  expect(rule.condition.regexFilter).toBe("^https://example\\.test/page\\?next=1$");
  const pattern = new RegExp(rule.condition.regexFilter);
  expect(pattern.test("https://example.test/page?next=1")).toBe(true);
  expect(pattern.test("https://example.test/page?next=1#section")).toBe(false);
  expect(pattern.test("https://example.test/page?next=12")).toBe(false);

  expect(exceptionRule("https://example.test/page#", 7).condition.regexFilter).toBe(
    "^https://example\\.test/page$",
  );
  expect(exceptionRule("https://example.test/page", 7).condition.regexFilter).toBe(
    "^https://example\\.test/page$",
  );
});
