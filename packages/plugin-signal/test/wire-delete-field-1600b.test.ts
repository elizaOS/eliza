import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { decodeSignalContent, padSignalPlaintext } from "../src/account/wire.ts"

function varint(value: number): number[] {
  const out: number[] = []
  let remaining = BigInt(value)
  while (remaining >= 128n) {
    out.push(Number((remaining & 127n) | 128n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

function bytesField(fieldNumber: number, payload: readonly number[]): number[] {
  return [...varint((fieldNumber << 3) | 2), ...varint(payload.length), ...payload]
}

function varintField(fieldNumber: number, value: number): number[] {
  return [...varint(fieldNumber << 3), ...varint(value)]
}

function contentOf(dataMessage: readonly number[]) {
  return decodeSignalContent(padSignalPlaintext(Uint8Array.from(bytesField(1, dataMessage))))
}

it.effect("signal wire reads a delete-for-everyone at DataMessage field 17 and no bodyRange as one", () =>
  Effect.sync(() => {
    const deleteField = bytesField(17, varintField(1, 1700000000000))
    assert.strictEqual(contentOf(deleteField).dataMessage?.deleteTargetTimestamp, 1700000000000)
    const body = bytesField(1, [104, 105])
    assert.strictEqual(contentOf([...body, ...deleteField]).dataMessage?.deleteTargetTimestamp, 1700000000000)
    const bodyRange = bytesField(18, [...varintField(1, 5), ...varintField(2, 2)])
    const formatted = contentOf([...body, ...bodyRange]).dataMessage
    assert.strictEqual(formatted?.body, "hi")
    assert.strictEqual(formatted?.deleteTargetTimestamp, undefined)
  }),
)
