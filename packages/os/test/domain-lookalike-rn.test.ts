// spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { expect, it } from "vitest";
import { detectDomainLookalike } from "../browser/protection/domain-lookalike.mjs";

it("an rn or vv spelling of a known site warns and the known site itself does not (spec/os/browser/protection.md, 'A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean')", () => {
  expect(detectDomainLookalike("https://arnazon.example.com/", ["amazon.com"])?.suggested).toBe("https://amazon.com/");
  expect(detectDomainLookalike("https://vvhatsapp.example.com/", ["whatsapp.com"])?.suggested).toBe("https://whatsapp.com/");
  expect(detectDomainLookalike("https://amazon.com/", ["amazon.com"])).toBeNull();
  expect(detectDomainLookalike("https://example.com/", ["amazon.com"])).toBeNull();
});
