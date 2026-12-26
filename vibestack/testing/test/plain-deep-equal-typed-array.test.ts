import { expect, test } from "vitest";
import { deepEqual } from "../plain-properties.ts";

test("typed arrays compare by constructor and bytes, not by index keys", () => {
  expect(deepEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
  expect(deepEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
  expect(deepEqual(new Uint8Array([1, 2]), new Int16Array([1, 2]))).toBe(false);
  expect(deepEqual(new Uint8Array([1, 2]), { 0: 1, 1: 2 })).toBe(false);
  expect(deepEqual(new DataView(new ArrayBuffer(2)), {})).toBe(false);
  expect(deepEqual({ bytes: new Uint8Array([9]) }, { bytes: new Uint8Array([8]) })).toBe(false);
});
