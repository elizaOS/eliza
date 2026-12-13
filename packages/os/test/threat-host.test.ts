// spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { expect, it } from "vitest";
import { compileThreatRules, neverBlockHosts } from "../browser/protection/policy.mjs";

it("an IP address is refused as a threat or never-block host and a named host is blocked (spec/os/browser/protection.md, 'A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean')", () => {
  const extension = "a".repeat(32);
  expect(compileThreatRules(["evil.example.com"], extension)).toHaveLength(2);
  expect(() => compileThreatRules(["1.2.3.4"], extension)).toThrow();
  expect(() => neverBlockHosts(["1.2.3.4"])).toThrow();
  expect(neverBlockHosts(["example.com"])).toEqual(["example.com"]);
});
