// spec/os/browser/protection.md, "A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean"
import { expect, it } from "vitest";
import { reputationHost } from "../browser/protection/reputation.mjs";

it("a host with repeated trailing dots is the listed host and a plain host stands (spec/os/browser/protection.md, 'A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean')", () => {
  expect(reputationHost("Evil.Example.COM..")).toBe("evil.example.com");
  expect(reputationHost("evil.example.com.")).toBe("evil.example.com");
  expect(reputationHost("evil.example.com")).toBe("evil.example.com");
});
