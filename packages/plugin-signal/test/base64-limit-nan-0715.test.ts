import { assert, it } from "@effect/vitest"
import { decodeValidatedBase64 } from "../src/account/wire.ts"

it("refuses an attachment under a size limit that is not a number", () => {
  assert.throws(() => decodeValidatedBase64("aGVsbG8=", Number.NaN))
  assert.throws(() => decodeValidatedBase64("aGVsbG8=", Number.POSITIVE_INFINITY))
  assert.throws(() => decodeValidatedBase64("aGVsbG8=", 0))
  assert.strictEqual(decodeValidatedBase64("aGVsbG8=", 5).toString("utf8"), "hello")
  assert.throws(() => decodeValidatedBase64("aGVsbG8=", 4))
})
