import { expect, test } from "vitest"
import { deepEqual } from "../plain-properties.ts"

test("a set matches each of its members once", () => {
  expect(deepEqual(new Set([{ a: 1 }, { a: 1 }]), new Set([{ a: 1 }, { a: 2 }]))).toBe(false)
  expect(deepEqual(new Set([{ a: 1 }, { a: 2 }]), new Set([{ a: 2 }, { a: 1 }]))).toBe(true)
  expect(deepEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true)
})
