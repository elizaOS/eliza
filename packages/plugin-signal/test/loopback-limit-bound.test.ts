import { assert, it } from "@effect/vitest"
import { boundedSignalLoopbackLimit } from "../src/account/backend-loopback.ts"

it("NaN signal loopback limits fall back to the call-site minimum", () => {
  assert.strictEqual(boundedSignalLoopbackLimit(Number.NaN, 50, 200), 50)
  assert.strictEqual(boundedSignalLoopbackLimit(Number.NaN, 1, 200), 1)
  assert.strictEqual(boundedSignalLoopbackLimit(Number.POSITIVE_INFINITY, 1, 100), 1)
  assert.strictEqual(boundedSignalLoopbackLimit(7.9, 1, 200), 7)
  assert.strictEqual(boundedSignalLoopbackLimit(999, 1, 100), 100)
  assert.strictEqual(boundedSignalLoopbackLimit(10, 50, 200), 50)
})
