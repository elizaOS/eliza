import { expect, test } from "vitest";
import { wireValue } from "../plain-properties.ts";

test("a set of maps does not wire as an array of plain objects", () => {
  const wired = wireValue(new Set([new Map([["a", 1]])]));
  expect(wired).toEqual({ $vibestackSet: [{ a: 1 }] });
  expect(wired).not.toEqual(wireValue([{ a: 1 }]));
  expect(wired).not.toEqual(wireValue(new Set([{ a: 1 }])));
  expect(wired).not.toEqual(wireValue([new Map([["a", 1]])]));
});

test("ordinary sets keep the bare array wire form", () => {
  expect(wireValue(new Set([1, 2]))).toEqual([1, 2]);
  expect(wireValue({ tags: new Set(["x"]) })).toEqual({ tags: ["x"] });
});
