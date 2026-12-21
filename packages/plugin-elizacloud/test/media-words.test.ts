// spec/elizaCloud/index.md, "Story: See which configured Cloud models can answer my request"
import { assert, describe, it } from "@effect/vitest"
import {
  readCloudImageMediaTypeWord,
  readCloudImageUrlWord,
  readCloudMediaTypeWord,
  readCloudResponseFormatWord,
} from "../src/media-words.ts"

describe("One reader for Cloud media, image-url and response-format words", () => {
  it("reads the media-type essence trimmed, lowercased and past parameters", () => {
    for (const word of ["image/png", "IMAGE/PNG", " image/png ", "image/png;charset=binary"]) {
      assert.strictEqual(readCloudMediaTypeWord(word), "image/png", word)
      assert.strictEqual(readCloudImageMediaTypeWord(word), "image/png", word)
    }
    assert.strictEqual(readCloudMediaTypeWord(" Audio/WAV ; codecs=1"), "audio/wav")
    assert.strictEqual(readCloudMediaTypeWord(""), undefined)
    assert.strictEqual(readCloudMediaTypeWord("  ; charset=utf-8"), undefined)
    assert.strictEqual(readCloudMediaTypeWord(undefined), undefined)
  })

  it("refuses a media type that does not name an image", () => {
    for (const word of ["text/plain", "image", "image/", "image/png/extra", "", undefined]) {
      assert.strictEqual(readCloudImageMediaTypeWord(word), undefined, String(word))
    }
    assert.strictEqual(readCloudImageMediaTypeWord("image/svg+xml"), "image/svg+xml")
  })

  it("reads image URL schemes and data prefixes however they are cased", () => {
    assert.strictEqual(
      readCloudImageUrlWord("https://cdn.example.com/cat.png"),
      "https://cdn.example.com/cat.png",
    )
    assert.strictEqual(
      readCloudImageUrlWord("HTTPS://cdn.example.com/Cat.PNG"),
      "https://cdn.example.com/Cat.PNG",
    )
    assert.strictEqual(
      readCloudImageUrlWord("data:image/png;base64,iVBORw0="),
      "data:image/png;base64,iVBORw0=",
    )
    assert.strictEqual(
      readCloudImageUrlWord("DATA:IMAGE/PNG;BASE64,iVBORw0="),
      "data:image/png;base64,iVBORw0=",
    )
    for (const word of ["ftp://cdn.example.com/cat.png", "data:text/plain;base64,aGk=", "data:image/png,iVBORw0=", ""]) {
      assert.strictEqual(readCloudImageUrlWord(word), undefined, word)
    }
  })

  it("reads the response-format word folded and refuses unknown words", () => {
    assert.strictEqual(readCloudResponseFormatWord("json_object"), "json_object")
    assert.strictEqual(readCloudResponseFormatWord(" JSON_OBJECT "), "json_object")
    assert.strictEqual(readCloudResponseFormatWord("Text"), "text")
    assert.strictEqual(readCloudResponseFormatWord("json"), undefined)
    assert.strictEqual(readCloudResponseFormatWord("constructor"), undefined)
    assert.strictEqual(readCloudResponseFormatWord(undefined), undefined)
  })
})
