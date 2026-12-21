import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { SignalWireError, decodeProvisionMessage, decodeSignalContent, decodeSignalEnvelope, padSignalPlaintext } from "../src/account/wire.ts"

function bytesField(fieldNumber: number, payload: readonly number[]): number[] {
  return [(fieldNumber << 3) | 2, payload.length, ...payload]
}

it.effect("signal wire admits no proto string field that is not valid UTF-8", () =>
  Effect.sync(() => {
    const invalidBody = bytesField(1, bytesField(1, [0xff, 0xfe, 0x41]))
    assert.strictEqual(decodeSignalContent(padSignalPlaintext(Uint8Array.from(invalidBody))).dataMessage, undefined)
    const envelope = decodeSignalEnvelope(Uint8Array.from([...bytesField(11, [0xff]), ...bytesField(8, [1, 2])]))
    assert.strictEqual(envelope.sourceServiceId, undefined)
    const validBody = bytesField(1, bytesField(1, [...new TextEncoder().encode("héllo")]))
    assert.strictEqual(decodeSignalContent(padSignalPlaintext(Uint8Array.from(validBody))).dataMessage?.body, "héllo")
    const provision = Uint8Array.from([
      ...bytesField(1, [1, 2, 3]),
      ...bytesField(2, [4, 5, 6]),
      ...bytesField(4, [...new TextEncoder().encode("code")]),
      ...bytesField(8, [0xff]),
    ])
    let caught: unknown
    try {
      decodeProvisionMessage(provision)
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof SignalWireError)
    assert.strictEqual(caught.code, "SIGNAL_INVALID_PROVISION_MESSAGE")
  }),
)
