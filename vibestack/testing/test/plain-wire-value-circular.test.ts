import { expect, test } from "vitest";
import { wireValue } from "../plain-properties.ts";

test("cyclic values wire to a cyclic copy instead of overflowing", () => {
  const a: Record<string, unknown> = { x: 1n };
  a.self = a;
  const wired = wireValue(a) as Record<string, unknown>;
  expect(wired.x).toBe("1");
  expect(wired.self).toBe(wired);
});

test("shared sub-values stay shared and acyclic values wire as before", () => {
  const shared = { n: 1 };
  const wired = wireValue({ p: shared, q: shared, list: [1, "a"] }) as {
    p: unknown;
    q: unknown;
    list: unknown[];
  };
  expect(wired.p).toBe(wired.q);
  expect(wired.list).toEqual([1, "a"]);
  expect(wireValue(new Map([["k", 2n]]))).toEqual({ k: "2" });
  expect(wireValue(new Set([3n]))).toEqual(["3"]);
});
