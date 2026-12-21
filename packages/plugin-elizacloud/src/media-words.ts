// spec/elizaCloud/index.md, "Story: See which configured Cloud models can answer my request"
//
// One reader for the descriptive request words a Cloud model call carries:
// the media-type essence (image parts and transcription uploads), the image
// URL word (http/https scheme or a data:image base64 prefix), and the
// response-format word. Media types and URL schemes are case-insensitive
// descriptive words, and the transcription site already reads its mime type
// trimmed, lowercased and past any parameters, so every site now reads the
// same essence the same way instead of one site dropping an image part whose
// media type arrived as " IMAGE/PNG ; charset=binary" while another accepted
// the same spelling for audio. Unknown words name nothing: a non-image media
// type, a non-http(s)/data image URL, and an unrecognised response format
// are all refused rather than guessed at.

const imageMediaTypePattern = /^image\/[a-z0-9.+-]+$/
const dataImageUrlPattern =
  /^data:(image\/[a-z0-9.+-]+)(?:;[^;,]*)*;base64,([A-Za-z0-9+/=]+)$/i
const httpUrlPattern = /^(https?):\/\/(\S+)$/i

export type CloudResponseFormatWord = "json_object" | "text"

const responseFormatWords = new Map<string, CloudResponseFormatWord>([
  ["json_object", "json_object"],
  ["text", "text"],
])

export function readCloudMediaTypeWord(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  const essence = value.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return essence === "" ? undefined : essence
}

export function readCloudImageMediaTypeWord(
  value: string | undefined,
): string | undefined {
  const essence = readCloudMediaTypeWord(value)
  return essence !== undefined && imageMediaTypePattern.test(essence)
    ? essence
    : undefined
}

export function readCloudImageUrlWord(value: string): string | undefined {
  const trimmed = value.trim()
  const data = dataImageUrlPattern.exec(trimmed)
  if (data !== null) {
    return `data:${data[1]?.toLowerCase()};base64,${data[2]}`
  }
  const http = httpUrlPattern.exec(trimmed)
  if (http !== null) {
    return `${http[1]?.toLowerCase()}://${http[2]}`
  }
  return undefined
}

export function readCloudResponseFormatWord(
  value: string | undefined,
): CloudResponseFormatWord | undefined {
  if (value === undefined) return undefined
  return responseFormatWords.get(value.trim().toLowerCase())
}
