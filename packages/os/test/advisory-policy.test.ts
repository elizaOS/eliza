// spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { expect, it } from "vitest";
import { createProtectionAdvisory } from "../browser/protection/advisory.mjs";

it("a prototype copy key or a blank, repeated or unnamed reference domain is refused (spec/os/browser/protection.md, 'A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean')", () => {
  const api = {};
  expect(() => createProtectionAdvisory(api, { copy: { toString: "x" } })).toThrow();
  expect(() => createProtectionAdvisory(api, { referenceDomains: [""] })).toThrow();
  expect(() => createProtectionAdvisory(api, { referenceDomains: ["amazon.com", "amazon.com"] })).toThrow();
  expect(() => createProtectionAdvisory(api, { referenceDomains: ["Amazon.com", "amazon.com"] })).toThrow();
  for (const bad of [".", ".com", "com.", "a..com"]) expect(() => createProtectionAdvisory(api, { referenceDomains: [bad] })).toThrow();
  expect(createProtectionAdvisory(api, { referenceDomains: ["amazon.com"] })).toBeDefined();
});
