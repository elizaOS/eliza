// spec/telegram/conversation.md, "Story: Read and write a Telegram conversation"
//
// One reader for the descriptive media words a Telegram document carries:
// the download media-type essence, the photo/voice upload media types, and
// the file-extension word for an upload media type. A media type is a
// case-insensitive descriptive word and may carry parameters, and the
// document site already reads Telegram's own mimeType trimmed and
// lowercased, so the essence is read the same way here instead of a
// document declaring "text/plain; charset=utf-8" being refused a download
// while "text/plain" is allowed. The upload kind and media type arrive as
// exact typed literals, so those tables stay exact; an unrecognised
// download word names nothing rather than being guessed at.
import type {
  TelegramMediaMime,
  TelegramSendMediaKind,
  TelegramSendMediaMime,
} from "@elizaos/plugin-telegram-client"

const downloadMediaMimeWords = new Map<string, TelegramMediaMime>([
  ["image/jpeg", "image/jpeg"],
  ["image/png", "image/png"],
  ["image/webp", "image/webp"],
  ["image/gif", "image/gif"],
  ["application/pdf", "application/pdf"],
  ["text/plain", "text/plain"],
  ["text/csv", "text/csv"],
  ["application/json", "application/json"],
])

const photoUploadMediaMimeWords: ReadonlySet<TelegramSendMediaMime> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
])

const voiceUploadMediaMimeWords: ReadonlySet<TelegramSendMediaMime> = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/mpeg",
  "audio/mp4",
  "audio/webm",
])

const extensionByMediaMimeWord: Readonly<Record<TelegramSendMediaMime, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/json": "json",
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
}

export function readTelegramMediaMimeWord(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  const essence = value.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return essence === "" ? undefined : essence
}

export function readTelegramDownloadMediaMimeWord(
  value: string | undefined,
): TelegramMediaMime | undefined {
  const essence = readTelegramMediaMimeWord(value)
  return essence === undefined
    ? undefined
    : downloadMediaMimeWords.get(essence)
}

export function telegramMediaMimeAllowedForKind(
  kind: TelegramSendMediaKind,
  mime: TelegramSendMediaMime,
): boolean {
  if (kind === "photo") return photoUploadMediaMimeWords.has(mime)
  if (kind === "voice") return voiceUploadMediaMimeWords.has(mime)
  return true
}

export function telegramMediaExtensionWord(
  mime: TelegramSendMediaMime,
): string {
  return extensionByMediaMimeWord[mime]
}
