import { assert, describe, it } from "@effect/vitest"
import { normalizeE164Phone } from "../src/account/wire.ts"

describe("normalizeE164Phone", () => {
  it("accepts plain and formatted E.164 numbers", () => {
    assert.strictEqual(normalizeE164Phone("+14155550132"), "+14155550132")
    assert.strictEqual(normalizeE164Phone("+1 (415) 555-0132"), "+14155550132")
    assert.strictEqual(normalizeE164Phone("+44 20 7946 0958"), "+442079460958")
  })

  it("rejects letters instead of folding extension digits into the number", () => {
    assert.strictEqual(normalizeE164Phone("+14155550132 ext 9"), undefined)
    assert.strictEqual(normalizeE164Phone("+14155550132 x9"), undefined)
    assert.strictEqual(normalizeE164Phone("call +14155550132"), undefined)
    assert.strictEqual(normalizeE164Phone("+1-800-FLOWERS"), undefined)
  })

  it("rejects numbers without a country code or with a leading zero", () => {
    assert.strictEqual(normalizeE164Phone("14155550132"), undefined)
    assert.strictEqual(normalizeE164Phone("+0123456789"), undefined)
  })
})
