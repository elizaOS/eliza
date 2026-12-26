// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"
import { assert, it } from "@effect/vitest"
import {
  decodeProvisionEnvelope,
  encodeProvisionEnvelope,
  encodeProvisionMessage,
  encodeSignalEnvelope,
  encodeSignalTextContent,
  SignalWireError,
} from "../src/account/wire.ts"

it('refuses to encode a Signal wire value its own decoder would refuse (spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely")', () => {
  const refused = [
    () => encodeSignalEnvelope({ type: 1, timestamp: 1.5, sourceDevice: 1 }),
    () => encodeSignalEnvelope({ type: Number.NaN, timestamp: 1, sourceDevice: 1 }),
    () => encodeSignalEnvelope({ type: 1, timestamp: 1, sourceDevice: Number.POSITIVE_INFINITY }),
    () => encodeSignalEnvelope({ type: 1, timestamp: -1, sourceDevice: 1 }),
    () => encodeSignalEnvelope({ type: 1, timestamp: 2 ** 53, sourceDevice: 1 }),
    () => encodeSignalTextContent("hi", 1000, { expireTimer: 1.5 }),
    () => encodeSignalTextContent("hi", 1000, { quote: { id: 2.5 } }),
    () => encodeProvisionEnvelope({ publicKey: new Uint8Array(0), body: new Uint8Array([1]) }),
    () => encodeProvisionEnvelope({ publicKey: new Uint8Array([1]), body: new Uint8Array(0) }),
    () => encodeProvisionMessage({
      aciIdentityKeyPublic: new Uint8Array([1]),
      aciIdentityKeyPrivate: new Uint8Array([2]),
      aci: "   ",
      provisioningCode: "123456",
    }),
    () => encodeProvisionMessage({
      aciIdentityKeyPublic: new Uint8Array(0),
      aciIdentityKeyPrivate: new Uint8Array([2]),
      aci: "aci-1",
      provisioningCode: "123456",
    }),
  ]
  for (const encode of refused) {
    assert.throws(encode, SignalWireError)
  }
  const envelope = encodeProvisionEnvelope({ publicKey: new Uint8Array([1, 2]), body: new Uint8Array([3]) })
  assert.deepStrictEqual(decodeProvisionEnvelope(envelope), {
    publicKey: new Uint8Array([1, 2]),
    body: new Uint8Array([3]),
  })
  assert.isAbove(encodeSignalEnvelope({ type: 1, timestamp: 1700000000000, sourceDevice: 1 }).length, 0)
  assert.isAbove(encodeSignalTextContent("hi", 1700000000000, { expireTimer: 3600 }).length, 0)
})
