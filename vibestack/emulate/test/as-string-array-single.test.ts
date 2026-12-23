import { expect, test } from "vitest";
import { asNumberArray, asStringArray } from "../server.ts";

test("a single string narrows to a one-element string array", () => {
  expect(asStringArray("tag")).toEqual(["tag"]);
  expect(asStringArray("")).toEqual([""]);
});

test("arrays and non-strings keep their current narrowing", () => {
  expect(asStringArray(["a", 1, "b"])).toEqual(["a", "b"]);
  expect(asStringArray(3)).toBeUndefined();
  expect(asStringArray(undefined)).toBeUndefined();
  expect(asNumberArray(3)).toEqual([3]);
});
