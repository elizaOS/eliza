import { expect, test } from "vitest";
import { wireValue } from "../plain-properties.ts";

test("wireValue keeps every Map entry instead of merging stringified keys", () => {
  expect(wireValue(new Map<unknown, unknown>([[1, "num"], ["1", "str"]]))).toEqual([[1, "num"], ["1", "str"]]);
  expect(wireValue(new Map([["a", 1], ["b", 2]]))).toEqual({ a: 1, b: 2 });
});

test("wireValue stores a __proto__ entry as data, not as the prototype", () => {
  const wired = wireValue(new Map([["__proto__", { polluted: true }]])) as Record<string, unknown>;
  expect(Object.hasOwn(wired, "__proto__")).toBe(true);
  expect(JSON.stringify(wired)).toBe('{"__proto__":{"polluted":true}}');
  const fromObject = wireValue(JSON.parse('{"__proto__":{"polluted":true}}')) as Record<string, unknown>;
  expect(Object.hasOwn(fromObject, "__proto__")).toBe(true);
});
