// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"
import { assert, it } from "@effect/vitest"
import { serializeSignalPersistedEntries, setOwnSignalPersistedEntry } from "../src/account/backend-shared.ts"

it("lands a __proto__ persisted entry as an own entry that survives JSON round-trip", () => {
  const messages = new Map<string, readonly { readonly id: number }[]>([
    ["__proto__", [{ id: 1 }]],
    ["aci:11111111-2222-3333-4444-555555555555", [{ id: 2 }]],
    ["constructor", [{ id: 3 }]],
    ["note:self", [{ id: 4 }]],
  ])
  const record = serializeSignalPersistedEntries(messages.entries())
  assert.strictEqual(Object.hasOwn(record, "__proto__"), true)
  assert.deepStrictEqual(record["__proto__"], [{ id: 1 }])
  assert.strictEqual(Object.getPrototypeOf(record), Object.prototype)
  const roundTripped = JSON.parse(JSON.stringify(record)) as Record<string, unknown>
  assert.deepStrictEqual(Object.keys(roundTripped), [
    "__proto__",
    "aci:11111111-2222-3333-4444-555555555555",
    "constructor",
    "note:self",
  ])
  assert.deepStrictEqual(roundTripped["__proto__"], [{ id: 1 }])
})

it("keeps ordinary and inherited-name persisted entries intact", () => {
  const record = serializeSignalPersistedEntries<string>([
    ["aci:550e8400-e29b-41d4-a716-446655440000", "peer-key"],
    ["group:abc123", "group-key"],
    ["toString", "t"],
    ["hasOwnProperty", "h"],
    ["prototype", "p"],
  ])
  assert.strictEqual(record["aci:550e8400-e29b-41d4-a716-446655440000"], "peer-key")
  assert.strictEqual(record["group:abc123"], "group-key")
  assert.strictEqual(record["toString"], "t")
  assert.strictEqual(record["hasOwnProperty"], "h")
  assert.strictEqual(record["prototype"], "p")
  assert.strictEqual(Object.getPrototypeOf(record), Object.prototype)
})

it("lands keys exactly as written, with no trim or case folding", () => {
  const record = serializeSignalPersistedEntries<number>([
    [" Chat ", 1],
    ["chat", 2],
    ["CHAT", 3],
  ])
  assert.deepStrictEqual(Object.keys(record), [" Chat ", "chat", "CHAT"])
  assert.strictEqual(record[" Chat "], 1)
  assert.strictEqual(record["chat"], 2)
  assert.strictEqual(record["CHAT"], 3)
})

it("overwrites a repeated key and writes own enumerable entries", () => {
  const record: Record<string, number> = {}
  setOwnSignalPersistedEntry(record, "__proto__", 1)
  setOwnSignalPersistedEntry(record, "__proto__", 2)
  assert.strictEqual(record["__proto__"], 2)
  assert.deepStrictEqual(Object.getOwnPropertyDescriptor(record, "__proto__"), {
    value: 2,
    writable: true,
    enumerable: true,
    configurable: true,
  })
  assert.strictEqual(Object.getPrototypeOf(record), Object.prototype)
})

it("serializes an empty map to an empty record", () => {
  const record = serializeSignalPersistedEntries(new Map<string, string>().entries())
  assert.deepStrictEqual(record, {})
  assert.strictEqual(JSON.stringify(record), "{}")
})
