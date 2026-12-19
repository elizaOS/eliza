import { expect, test } from "vitest"
import { plain } from "../../gen/kinds.ts"

test("a map instance is read in key order, however the trace listed it", () => {
  const read = plain({ "#map": [["b", 2], ["a", 1], ["c", 3]] } as never, () => false)
  expect(Object.keys(read)).toEqual(["a", "b", "c"])
  expect(read).toEqual({ a: 1, b: 2, c: 3 })
})
