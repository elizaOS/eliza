// spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"
import { describe, expect, it } from "vitest";
import { detectDomainLookalike } from "../browser/protection/domain-lookalike.mjs";

describe('domain-lookalike detection (spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones")', () => {
  it("flags IDN homograph subdomains spoofing a known reference domain", () => {
    const result = detectDomainLookalike("https://\u0440aypal.com.evil.example/login", ["paypal.com"]);
    expect(result).toEqual({
      status: "lookalike",
      suggested: "https://paypal.com/",
      reason: "similar-domain",
    });
  });

  it("normalizes uppercase and trailing-dot knownSites without falsely flagging the official site", () => {
    expect(detectDomainLookalike("https://paypal.com/signin", ["PayPal.com."])).toBeNull();
    expect(detectDomainLookalike("https://paypa1.com/", ["PayPal.com."])).toEqual({
      status: "lookalike",
      suggested: "https://paypal.com/",
      reason: "similar-domain",
    });
  });

  it("flags a one-character substitution spelled with an astral-plane letter like a BMP one", () => {
    expect(detectDomainLookalike("https://paypa\u{10428}.com/", ["paypal.com"])).toEqual({
      status: "lookalike",
      suggested: "https://paypal.com/",
      reason: "similar-domain",
    });
    expect(detectDomainLookalike("https://paypa\u{10428}\u{10428}.com/", ["paypal.com"])).toBeNull();
  });

  it("returns null instead of throwing TypeError for malformed or empty addresses", () => {
    expect(detectDomainLookalike("not-a-valid-url", ["paypal.com"])).toBeNull();
    expect(detectDomainLookalike("", ["paypal.com"])).toBeNull();
  });
});
