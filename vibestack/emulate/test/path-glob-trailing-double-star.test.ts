import { expect, test } from "vitest";
import { matchesPathGlob } from "../server.ts";

test("a trailing /** matches the bare prefix as well as everything under it", () => {
  expect(matchesPathGlob("/api/**", "/api")).toBe(true);
  expect(matchesPathGlob("/api/**", "/api/")).toBe(true);
  expect(matchesPathGlob("/api/**", "/api/x/y")).toBe(true);
});

test("a trailing /** does not widen to sibling prefixes", () => {
  expect(matchesPathGlob("/api/**", "/apix")).toBe(false);
  expect(matchesPathGlob("/api/**", "/other")).toBe(false);
  expect(matchesPathGlob("/api/*", "/api")).toBe(false);
});
