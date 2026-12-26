// spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"; spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import { assert, describe, it } from "@effect/vitest"
import {
  isSignalServerCodeWord,
  readSignalErrorCodeWord,
  readSignalPhoneSharingWord,
} from "../src/account/signal-words.ts"

describe("One reader for Signal server and bridge reply words", () => {
  it("reads error-code words trimmed and uppercased, blank takes the fallback", () => {
    for (const code of ["FLOOD_WAIT", "SESSION_REVOKED", "CHAT_NOT_FOUND", "UNAUTHORIZED"]) {
      assert.strictEqual(readSignalErrorCodeWord(code, "UNREACHABLE"), code)
      assert.strictEqual(readSignalErrorCodeWord(code.toLowerCase(), "UNREACHABLE"), code)
      assert.strictEqual(readSignalErrorCodeWord(` ${code.toLowerCase()} `, "UNREACHABLE"), code)
    }
    assert.strictEqual(readSignalErrorCodeWord(undefined, "UPSTREAM_ERROR"), "UPSTREAM_ERROR")
    assert.strictEqual(readSignalErrorCodeWord("", "UPSTREAM_ERROR"), "UPSTREAM_ERROR")
    assert.strictEqual(readSignalErrorCodeWord("   ", "UNAUTHORIZED"), "UNAUTHORIZED")
    assert.strictEqual(readSignalErrorCodeWord(" some_new_code ", "UNREACHABLE"), "SOME_NEW_CODE")
  })

  it("folds the protective lowercase server code words", () => {
    for (const word of ["captcha_required", "mismatched_identity"]) {
      assert.isTrue(isSignalServerCodeWord(word, word), word)
      assert.isTrue(isSignalServerCodeWord(word.toUpperCase(), word), word)
      assert.isTrue(isSignalServerCodeWord(` ${word} `, word), word)
      assert.isFalse(isSignalServerCodeWord(`${word}_x`, word), word)
      assert.isFalse(isSignalServerCodeWord("", word), word)
      assert.isFalse(isSignalServerCodeWord(undefined, word), word)
    }
    assert.isFalse(isSignalServerCodeWord("captcha_required", "mismatched_identity"))
  })

  it("folds protective phone-sharing words, keeps everybody exact-literal", () => {
    assert.strictEqual(readSignalPhoneSharingWord("everybody", "contacts"), "everybody")
    assert.strictEqual(readSignalPhoneSharingWord("contacts", "everybody"), "contacts")
    assert.strictEqual(readSignalPhoneSharingWord("nobody", "everybody"), "nobody")
    assert.strictEqual(readSignalPhoneSharingWord(" Nobody ", "everybody"), "nobody")
    assert.strictEqual(readSignalPhoneSharingWord("CONTACTS", "everybody"), "contacts")
    for (const word of ["Everybody", "EVERYBODY", " everybody", "everybody ", "public", "", "constructor"]) {
      assert.strictEqual(readSignalPhoneSharingWord(word, "contacts"), "contacts", word)
    }
    assert.strictEqual(readSignalPhoneSharingWord(undefined, "nobody"), "nobody")
  })
})
