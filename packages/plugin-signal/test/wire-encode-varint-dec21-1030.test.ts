import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { SignalWireError, encodeSignalEnvelope, encodeSignalTextContent } from "../src/account/wire.ts"

it.effect("signal wire encoding refuses a varint value that is not a safe integer", () =>
  Effect.sync(() => {
    for (const encode of [
      () => encodeSignalTextContent("hi", 1.5),
      () => encodeSignalTextContent("hi", 1000, { expireTimer: Number.NaN }),
      () => encodeSignalTextContent("hi", 1000, { quote: { id: 2.5 } }),
      () => encodeSignalEnvelope({ type: Number.POSITIVE_INFINITY, sourceDevice: 1, timestamp: 1000 }),
    ]) {
      let caught: unknown
      try {
        encode()
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof SignalWireError)
      assert.strictEqual(caught.code, "SIGNAL_MALFORMED_PROTO")
    }
    assert.ok(encodeSignalTextContent("hi", 1000).length > 0)
    assert.ok(encodeSignalEnvelope({ type: 1, sourceDevice: 1, timestamp: 1000 }).length > 0)
  }),
)
