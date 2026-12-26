// spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones"
import { describe, expect, it } from "vitest";
import { detectDomainLookalike } from "../browser/protection/domain-lookalike.mjs";

describe('domain-lookalike digraph and hyphen-token patterns (spec/os/browser/protection.md, "Story: Block known-bad sites without blocking unknown ones")', () => {
  it("flags rn and vv digraphs that read as m and w", () => {
    expect(detectDomainLookalike("https://rnicrosoft.com/", ["microsoft.com"])).toEqual({
      status: "lookalike",
      suggested: "https://microsoft.com/",
      reason: "similar-domain",
    });
    expect(detectDomainLookalike("https://arnazon.com/", ["amazon.com"])).toEqual({
      status: "lookalike",
      suggested: "https://amazon.com/",
      reason: "similar-domain",
    });
  });

  it("flags a known brand carried as a hyphen token", () => {
    for (const host of ["paypal-login.com", "secure-paypal.com"])
      expect(detectDomainLookalike(`https://${host}/`, ["paypal.com"])).toEqual({
        status: "lookalike",
        suggested: "https://paypal.com/",
        reason: "similar-domain",
      });
  });

  it("does not flag the official site or a brand substring inside another word", () => {
    expect(detectDomainLookalike("https://paypal.com/signin", ["paypal.com"])).toBeNull();
    expect(detectDomainLookalike("https://pineapple.com/", ["apple.com"])).toBeNull();
    expect(detectDomainLookalike("https://microsoft.com/", ["microsoft.com"])).toBeNull();
  });
});
