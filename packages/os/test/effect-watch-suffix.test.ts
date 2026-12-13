// spec/os/browser/pageCommands.md, "Story: Act on the page only as the task allows"
import { expect, it } from "vitest";
import { sameSite } from "../browser/src/effect-watch.mjs";

it("another tenant of a shared suffix is another site and a subdomain of the page site stands (spec/os/browser/pageCommands.md, 'Story: Act on the page only as the task allows')", () => {
  expect(sameSite("alice.github.io", "bob.github.io")).toBe(false);
  expect(sameSite("shop.example.co.uk", "bank.example.co.uk")).toBe(true);
  expect(sameSite("alice.blogspot.com", "bob.blogspot.com")).toBe(false);
  expect(sameSite("alice.example.co.id", "bob.example.co.id")).toBe(true);
  expect(sameSite("www.example.com", "example.com")).toBe(true);
  expect(sameSite("api.example.co.uk", "www.example.co.uk")).toBe(true);
});
