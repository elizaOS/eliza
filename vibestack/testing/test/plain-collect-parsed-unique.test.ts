import { expect, test } from "vitest";
import { collectParsedUnique } from "../plain-properties.ts";

test("parsed candidates that only collide after JSON wiring stay distinct", () => {
  const parsed = collectParsedUnique([1n, "1", Number.NaN, null, new Set([1, 2]), [1, 2], { a: undefined }, {}], (c) => c);
  expect(parsed).toHaveLength(8);
});

test("genuinely equal parsed candidates still dedupe", () => {
  const parsed = collectParsedUnique([{ b: 2, a: 1 }, { a: 1, b: 2 }, new Set([2, 1]), new Set([1, 2])], (c) => c);
  expect(parsed).toHaveLength(2);
});
