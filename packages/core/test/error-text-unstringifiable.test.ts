// spec/core/protocols.md, "Story: Share canonical values across hosts and plugins"
import { assert, it } from "@effect/vitest"
import { asError, errorText } from "../src/utils/errors.vibe"

it('errorText and asError do not throw on unstringifiable thrown values (spec/core/protocols.md, "Story: Share canonical values across hosts and plugins")', () => {
  const nullPrototype: unknown = Object.create(null)
  const throwingToString: unknown = {
    toString(): string {
      throw new Error("boom")
    },
  }
  const throwingMessage = new Error("x")
  Object.defineProperty(throwingMessage, "message", {
    get(): string {
      throw new Error("getter boom")
    },
  })

  assert.strictEqual(errorText(nullPrototype), "[object Object]")
  assert.strictEqual(errorText(throwingToString), "[object Object]")
  assert.strictEqual(errorText(throwingMessage), "[object Error]")
  assert.strictEqual(asError(nullPrototype).message, "[object Object]")
  assert.strictEqual(asError(throwingToString).message, "[object Object]")

  assert.strictEqual(errorText(new Error("hi")), "hi")
  assert.strictEqual(errorText("plain"), "plain")
  assert.strictEqual(errorText(null), "null")
  assert.strictEqual(asError(42).message, "42")
  const original = new Error("original")
  assert.strictEqual(asError(original), original)
})
