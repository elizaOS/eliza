import { expect, test } from "vitest"
import { expandOutItf } from "../../simulator.ts"

test("a numbered trace file is numbered in its own directory", () => {
  expect(expandOutItf("traces.v1/out.itf.json", 2, true)).toBe("traces.v1/out2.itf.json")
  expect(expandOutItf("traces.v1/out", 2, true)).toBe("traces.v1/out2")
  expect(expandOutItf(".trace", 2, true)).toBe(".trace2")
  expect(expandOutItf("trace.itf.json", 2, true)).toBe("trace2.itf.json")
  expect(expandOutItf("traces.v1/out-{seq}.itf.json", 2, true)).toBe("traces.v1/out-2.itf.json")
  expect(expandOutItf("traces.v1/out.itf.json", 2, false)).toBe("traces.v1/out.itf.json")
})
