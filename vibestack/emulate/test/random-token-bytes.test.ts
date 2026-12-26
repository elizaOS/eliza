import { expect, test } from "vitest";
import { randomToken } from "../server.ts";

test("randomToken never returns a prefix-only token for a non-positive size", () => {
  for (const bytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    const token = randomToken("tok_", bytes);
    expect(token.startsWith("tok_")).toBe(true);
    expect(token.length).toBeGreaterThan("tok_".length);
  }
});

test("randomToken still honours a positive integer size", () => {
  // 4 random bytes encode to 6 base64url characters.
  expect(randomToken("tok_", 4)).toHaveLength("tok_".length + 6);
});
