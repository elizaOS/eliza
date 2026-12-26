// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"
import { assert, it } from "@effect/vitest"
import { parseRetryAfterSeconds } from "../src/account/backend-shared.ts"

const nowMs = Date.parse("Wed, 16 Dec 2026 12:00:00 GMT")

it("reads a Retry-After header in both forms RFC 9110 allows (spec/signal/index.md, \"The loopback Signal bridge admits only authenticated local requests\")", () => {
  assert.strictEqual(parseRetryAfterSeconds("120", nowMs), 120)
  assert.strictEqual(parseRetryAfterSeconds("0", nowMs), 0)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 13:00:00 GMT", nowMs), 3600)
  assert.strictEqual(parseRetryAfterSeconds("Wednesday, 16-Dec-26 13:00:00 GMT", nowMs), 3600)
  assert.strictEqual(parseRetryAfterSeconds("Wed Dec 16 13:00:00 2026", nowMs), 3600)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 11:59:00 GMT", nowMs), 0)
  // A leap second rolls to the next minute: 23:59:60 is 00:00:00 the next day.
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 23:59:60 GMT", nowMs), 43_200)
  assert.strictEqual(parseRetryAfterSeconds("Wednesday, 16-Dec-26 23:59:60 GMT", nowMs), 43_200)
  assert.strictEqual(parseRetryAfterSeconds("Wed Dec 16 23:59:60 2026", nowMs), 43_200)
})

it("refuses a Retry-After value that names no wait (spec/signal/index.md, \"The loopback Signal bridge admits only authenticated local requests\")", () => {
  assert.strictEqual(parseRetryAfterSeconds(null, nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("0x10", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("1e3", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("-5", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("1.5", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 30 Feb 2026 13:00:00 GMT", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("Thu, 16 Dec 2026 13:00:00 GMT", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("99999999999999999999", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 23:59:61 GMT", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 23:58:60 GMT", nowMs), undefined)
  assert.strictEqual(parseRetryAfterSeconds("Wed, 16 Dec 2026 12:00:60 GMT", nowMs), undefined)
})
