// spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { expect, it } from "vitest";
import { plausibleTime } from "../browser/protection/policy.mjs";

it("a negative or fractional feed time is refused and a real instant is read (spec/os/browser/protection.md, 'A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean')", () => {
  expect(plausibleTime(1700000000000, 1700000000000)).toBe(true);
  expect(plausibleTime(-86400000, 1700000000000)).toBe(false);
  expect(plausibleTime(1.5, 1700000000000)).toBe(false);
  expect(plausibleTime(1700000600000, 1700000000000)).toBe(false);
});
