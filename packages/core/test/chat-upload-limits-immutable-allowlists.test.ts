// spec/core/protocols.md, "Story: Share canonical values across hosts and plugins"
import { assert, it } from "@effect/vitest"
import {
  CHAT_IMAGE_MIME_TYPES,
  CHAT_IMAGE_MIME_TYPE_SET,
  CHAT_UPLOAD_MIME_TYPES,
  CHAT_UPLOAD_MIME_TYPE_SET,
} from "../src/chat-upload-limits.vibe"

it("CHAT_IMAGE_MIME_TYPES and CHAT_UPLOAD_MIME_TYPES arrays are frozen against runtime tampering", () => {
  assert.strictEqual(Object.isFrozen(CHAT_IMAGE_MIME_TYPES), true)
  assert.strictEqual(Object.isFrozen(CHAT_UPLOAD_MIME_TYPES), true)
  assert.throws(() => {
    ;(CHAT_IMAGE_MIME_TYPES as unknown as string[]).push("image/svg+xml")
  }, TypeError)
  assert.throws(() => {
    ;(CHAT_UPLOAD_MIME_TYPES as unknown as string[]).push("text/html")
  }, TypeError)
  assert.strictEqual(CHAT_IMAGE_MIME_TYPES.includes("image/svg+xml" as never), false)
  assert.strictEqual(CHAT_UPLOAD_MIME_TYPES.includes("text/html" as never), false)
})

it("CHAT_IMAGE_MIME_TYPE_SET and CHAT_UPLOAD_MIME_TYPE_SET expose immutable ReadonlySet views without add/delete/clear", () => {
  assert.strictEqual(Object.isFrozen(CHAT_IMAGE_MIME_TYPE_SET), true)
  assert.strictEqual(Object.isFrozen(CHAT_UPLOAD_MIME_TYPE_SET), true)
  assert.strictEqual("add" in CHAT_IMAGE_MIME_TYPE_SET, false)
  assert.strictEqual("delete" in CHAT_IMAGE_MIME_TYPE_SET, false)
  assert.strictEqual("clear" in CHAT_IMAGE_MIME_TYPE_SET, false)
  assert.strictEqual("add" in CHAT_UPLOAD_MIME_TYPE_SET, false)
  assert.strictEqual("delete" in CHAT_UPLOAD_MIME_TYPE_SET, false)
  assert.strictEqual("clear" in CHAT_UPLOAD_MIME_TYPE_SET, false)
})

it("immutable MIME sets preserve full ReadonlySet lookup and iteration semantics", () => {
  assert.strictEqual(CHAT_IMAGE_MIME_TYPE_SET.size, CHAT_IMAGE_MIME_TYPES.length)
  assert.strictEqual(CHAT_UPLOAD_MIME_TYPE_SET.size, CHAT_UPLOAD_MIME_TYPES.length)
  assert.strictEqual(CHAT_IMAGE_MIME_TYPE_SET.has("image/png"), true)
  assert.strictEqual(CHAT_IMAGE_MIME_TYPE_SET.has("text/html"), false)
  assert.strictEqual(CHAT_UPLOAD_MIME_TYPE_SET.has("application/pdf"), true)
  assert.strictEqual(CHAT_UPLOAD_MIME_TYPE_SET.has("application/javascript"), false)
  assert.deepStrictEqual([...CHAT_IMAGE_MIME_TYPE_SET], [...CHAT_IMAGE_MIME_TYPES])
  assert.deepStrictEqual([...CHAT_UPLOAD_MIME_TYPE_SET.keys()], [...CHAT_UPLOAD_MIME_TYPES])
  assert.deepStrictEqual([...CHAT_UPLOAD_MIME_TYPE_SET.values()], [...CHAT_UPLOAD_MIME_TYPES])
  assert.deepStrictEqual(
    [...CHAT_IMAGE_MIME_TYPE_SET.entries()],
    CHAT_IMAGE_MIME_TYPES.map((m) => [m, m]),
  )
  const visited: string[] = []
  CHAT_IMAGE_MIME_TYPE_SET.forEach((value, value2, set) => {
    assert.strictEqual(value, value2)
    assert.strictEqual(set, CHAT_IMAGE_MIME_TYPE_SET)
    visited.push(value)
  })
  assert.deepStrictEqual(visited, [...CHAT_IMAGE_MIME_TYPES])
})
