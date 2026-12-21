import { expect, test } from "vitest";
import { generateMalformedPayloads, SeededRng } from "../plain-properties.ts";

test("a non-finite malformed count returns just the base payloads instead of looping forever", () => {
  const base = generateMalformedPayloads(new SeededRng(1), { type: "x" }, 0);
  expect(generateMalformedPayloads(new SeededRng(1), { type: "x" }, Number.POSITIVE_INFINITY)).toEqual(base);
  expect(generateMalformedPayloads(new SeededRng(1), { type: "x" }, Number.NaN)).toEqual(base);
});

test("fractional and negative counts are floored and clamped", () => {
  const base = generateMalformedPayloads(new SeededRng(1), { type: "x" }, 0);
  expect(generateMalformedPayloads(new SeededRng(1), { type: "x" }, 2.9)).toHaveLength(base.length + 2);
  expect(generateMalformedPayloads(new SeededRng(1), { type: "x" }, -5)).toEqual(base);
});
