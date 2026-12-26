// spec/telegram/conversation.md, "Story: Read and write a Telegram conversation"
import { assert, describe, it } from "@effect/vitest"
import {
  readTelegramDownloadMediaMimeWord,
  readTelegramMediaMimeWord,
  telegramMediaExtensionWord,
  telegramMediaMimeAllowedForKind,
} from "../src/account/media-words.ts"

describe("One reader for Telegram media words", () => {
  it("reads the download media-type essence trimmed, lowercased and past parameters", () => {
    for (const word of ["text/plain", "TEXT/PLAIN", " text/plain ", "text/plain; charset=utf-8", "Text/Plain;charset=UTF-8"]) {
      assert.strictEqual(readTelegramMediaMimeWord(word), "text/plain", word)
      assert.strictEqual(readTelegramDownloadMediaMimeWord(word), "text/plain", word)
    }
    assert.strictEqual(readTelegramDownloadMediaMimeWord(" IMAGE/PNG ; charset=binary"), "image/png")
    assert.strictEqual(readTelegramDownloadMediaMimeWord("application/json; charset=utf-8"), "application/json")
    assert.strictEqual(readTelegramMediaMimeWord(""), undefined)
    assert.strictEqual(readTelegramMediaMimeWord("  ; charset=utf-8"), undefined)
    assert.strictEqual(readTelegramMediaMimeWord(undefined), undefined)
  })

  it("refuses a download word outside the allowed family", () => {
    for (const word of ["application/octet-stream", "audio/ogg", "text/html", "image/svg+xml", "constructor", "__proto__", "", undefined]) {
      assert.strictEqual(readTelegramDownloadMediaMimeWord(word), undefined, String(word))
    }
  })

  it("keeps the exact upload kind and extension words", () => {
    assert.strictEqual(telegramMediaMimeAllowedForKind("photo", "image/png"), true)
    assert.strictEqual(telegramMediaMimeAllowedForKind("photo", "image/gif"), false)
    assert.strictEqual(telegramMediaMimeAllowedForKind("voice", "audio/ogg"), true)
    assert.strictEqual(telegramMediaMimeAllowedForKind("voice", "image/png"), false)
    assert.strictEqual(telegramMediaMimeAllowedForKind("document", "application/pdf"), true)
    assert.strictEqual(telegramMediaExtensionWord("image/jpeg"), "jpg")
    assert.strictEqual(telegramMediaExtensionWord("audio/mpeg"), "mp3")
    assert.strictEqual(telegramMediaExtensionWord("application/json"), "json")
  })
})
