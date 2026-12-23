// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/chats.md, "Choosing a filter, searching, refreshing or paging loads pages under ticketed reads and single-use cursors"
import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type {
  SignalAttachmentMime,
  SignalChat,
  SignalDisappearingTimer,
  SignalPrivacySettings,
} from "@elizaos/plugin-signal-client"
import type { SignalTrouble } from "./api.vibe"
import { SignalWireError } from "./wire.ts"

export const DEFAULT_TIMEOUT_MS = 15_000
export const MEDIA_TIMEOUT_MS = 30_000
export const MAX_RESPONSE_BYTES = 12 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 4
export const MAX_CACHED_MESSAGES_PER_CHAT = 500
export const MAX_CACHED_ATTACHMENTS = 32
export const CACHED_ATTACHMENT_TTL_MS = 15 * 60_000
export const MAX_BRIDGE_MSG_IDS = 5_000
export const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const WIRE_CHAT_ID_RE = /^(?:aci:[A-Za-z0-9_-]{1,64}|group:[A-Za-z0-9_-]{1,64}|note:self|\+[1-9][0-9]{6,14})$/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])
const fileWriteQueues = new Map<string, Promise<void>>()

export function parseSignalServiceUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new SignalWireError(500, "SIGNAL_INVALID_SERVICE_URL", "Signal service URL is not valid.")
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SignalWireError(500, "SIGNAL_INVALID_SERVICE_URL", "Signal service URL must not embed credentials.")
  }
  const isHttps = parsed.protocol === "https:"
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  if (!isHttps && !isLoopbackHttp) {
    throw new SignalWireError(500, "SIGNAL_INVALID_SERVICE_URL", "Signal service URL must use https:// or a loopback http:// host.")
  }
  return parsed.toString().replace(/\/+$/, "")
}

export const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<SignalAttachmentMime> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "audio/aac",
  "audio/ogg",
  "video/mp4",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
])

export interface SignalStoreCipher {
  readonly seal: (plaintext: string) => string
  readonly open: (encoded: string) => string
}

export interface SignalBackendStorage {
  readonly stateFile?: string
  readonly cipher?: SignalStoreCipher
}

export function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

export function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === "string" ? val : undefined
}

export function readNum(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key]
  return typeof val === "number" && Number.isFinite(val) ? val : undefined
}

export function readBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key]
  return typeof val === "boolean" ? val : undefined
}

export function asDisappearingTimer(raw: number | undefined): SignalDisappearingTimer {
  if (raw === 30 || raw === 300 || raw === 3600 || raw === 86400 || raw === 604800 || raw === 2419200) return raw
  return 0
}

export function defaultPrivacySettings(): SignalPrivacySettings {
  return {
    readReceipts: true,
    typingIndicators: true,
    linkPreviews: true,
    sealedSender: true,
    defaultDisappearingSeconds: 0,
    phoneNumberSharing: "contacts",
  }
}

export function normalizeAttachmentMime(raw: string | undefined): SignalAttachmentMime {
  if (raw === undefined) return "application/octet-stream"
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? ""
  return ALLOWED_ATTACHMENT_MIMES.has(base as SignalAttachmentMime)
    ? (base as SignalAttachmentMime)
    : "application/octet-stream"
}

export function normalizeWireChatId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith("aci:")) {
    const bare = trimmed.slice(4)
    if (BARE_UUID_RE.test(bare)) return `aci:${bare.toLowerCase()}`
  }
  if (WIRE_CHAT_ID_RE.test(trimmed)) return trimmed
  if (BARE_UUID_RE.test(trimmed)) return `aci:${trimmed.toLowerCase()}`
  const cleaned = trimmed.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)
  return `aci:${cleaned !== "" ? cleaned : "unknown"}`
}

export function troubleFromCause(cause: unknown): SignalTrouble {
  if (cause instanceof SignalWireError) {
    const seconds = "retryAfter" in cause && typeof (cause as { retryAfter?: unknown }).retryAfter === "number"
      ? (cause as { retryAfter: number }).retryAfter
      : 0
    return {
      code: cause.code,
      seconds,
      status: cause.status,
      ...(cause.message.trim() !== "" ? { message: cause.message.trim() } : {}),
    }
  }
  if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string") {
    const status = "status" in cause && typeof cause.status === "number" ? cause.status : undefined
    const message = "message" in cause && typeof cause.message === "string" && cause.message.trim() !== "" ? cause.message.trim() : undefined
    return {
      code: cause.code.toUpperCase(),
      seconds: 0,
      ...(status === undefined ? {} : { status }),
      ...(message === undefined ? {} : { message }),
    }
  }
  return { code: "UNREACHABLE", seconds: 0 }
}

export function parseOffsetCursor(cursor: string): number {
  const trimmed = cursor.trim()
  const match = /^p:([0-9]{1,7})$/.exec(trimmed)
  if (match === null) return 0
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function paginateSlice<T>(items: readonly T[], cursor: string, limit: number): { readonly items: readonly T[]; readonly cursor: string } {
  const clamped = Math.max(1, Math.trunc(limit))
  const start = parseOffsetCursor(cursor)
  const slice = items.slice(start, start + clamped)
  const next = start + slice.length
  return {
    items: slice,
    cursor: next < items.length ? `p:${next}` : "",
  }
}

function compareExactText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// One total order for every chat page, whichever backend listed the chats:
// pinned first, then most recent last message, then title (locale order with
// an exact-text tiebreak for collator-equal titles), then the exact chat id.
// Offset cursors page through this order, so it must not depend on the order
// a bridge fetch or a local map happened to hand the chats over in.
export function compareSignalChats(left: SignalChat, right: SignalChat): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
  const leftAt = left.lastMessage?.timestamp ?? 0
  const rightAt = right.lastMessage?.timestamp ?? 0
  if (leftAt !== rightAt) return rightAt - leftAt
  return (
    left.title.localeCompare(right.title)
    || compareExactText(left.title, right.title)
    || compareExactText(left.chat, right.chat)
  )
}

export function filterChatsPage(
  all: readonly SignalChat[],
  query: { readonly filter: string; readonly query: string; readonly cursor?: string; readonly limit: number },
): { readonly chats: readonly SignalChat[]; readonly cursor: string; readonly found: number; readonly unread: number; readonly requests: number; readonly now: number } {
  const needle = query.query.trim().toLowerCase()
  const filtered = all.filter((c) => {
    if (needle !== "" && !c.title.toLowerCase().includes(needle) && !c.chat.toLowerCase().includes(needle)) return false
    if (query.filter === "unread") return c.unread > 0 && !c.archived
    if (query.filter === "direct") return c.kind === "DirectChat" && !c.archived && c.requestState === "Accepted"
    if (query.filter === "groups") return c.kind === "GroupV2" && !c.archived
    if (query.filter === "requests") return c.requestState === "PendingRequest"
    if (query.filter === "archived") return c.archived
    if (query.filter === "note-to-self") return c.kind === "NoteToSelf"
    return !c.archived && c.requestState !== "PendingRequest"
  })
  filtered.sort(compareSignalChats)
  const unread = all.reduce((sum, c) => sum + (c.archived || c.muted ? 0 : c.unread), 0)
  const requests = all.filter((c) => c.requestState === "PendingRequest").length
  const page = paginateSlice(filtered, query.cursor ?? "", query.limit)
  return { chats: page.items, cursor: page.cursor, found: page.items.length, unread, requests, now: Date.now() }
}

export function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = AbortSignal.timeout(ms)
    const done = () => {
      signal?.removeEventListener("abort", done)
      timer.removeEventListener("abort", done)
      resolve()
    }
    timer.addEventListener("abort", done, { once: true })
    signal?.addEventListener("abort", done, { once: true })
  })
}

export async function loadPersistedState(storage: SignalBackendStorage | undefined): Promise<Record<string, unknown> | undefined> {
  if (storage?.stateFile === undefined) return undefined
  let raw: string
  try {
    raw = (await readFile(storage.stateFile, "utf8")).trim()
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined
    if (code === "ENOENT") return undefined
    throw new SignalWireError(500, "STORE_CORRUPT", "Local Signal state file could not be read.")
  }
  if (raw === "") return undefined
  const plain = storage.cipher !== undefined ? storage.cipher.open(raw) : raw
  try {
    return asRecord(JSON.parse(plain))
  } catch {
    throw new SignalWireError(500, "STORE_CORRUPT", "Local Signal state file is unreadable.")
  }
}

export function savePersistedState(storage: SignalBackendStorage | undefined, payload: Record<string, unknown>): Promise<void> {
  if (storage?.stateFile === undefined) return Promise.resolve()
  const targetFile = storage.stateFile
  const prior = fileWriteQueues.get(targetFile) ?? Promise.resolve()
  const run = prior.catch(() => undefined).then(async () => {
    const json = JSON.stringify(payload)
    const encoded = storage.cipher !== undefined ? storage.cipher.seal(json) : json
    await mkdir(dirname(targetFile), { recursive: true, mode: 0o700 })
    const tmp = `${targetFile}.${randomBytes(6).toString("hex")}.tmp`
    try {
      await writeFile(tmp, encoded, { encoding: "utf8", mode: 0o600 })
      await rename(tmp, targetFile)
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw err
    }
  })
  const tracked = run.catch(() => undefined).finally(() => {
    if (fileWriteQueues.get(targetFile) === tracked) fileWriteQueues.delete(targetFile)
  })
  fileWriteQueues.set(targetFile, tracked)
  return run
}

export function mergePrivacySettings(raw: Record<string, unknown>, base: SignalPrivacySettings): SignalPrivacySettings {
  if (Object.keys(raw).length === 0) return base
  const share = readStr(raw, "phoneNumberSharing")
  return {
    readReceipts: readBool(raw, "readReceipts") ?? base.readReceipts,
    typingIndicators: readBool(raw, "typingIndicators") ?? base.typingIndicators,
    linkPreviews: readBool(raw, "linkPreviews") ?? base.linkPreviews,
    sealedSender: readBool(raw, "sealedSender") ?? base.sealedSender,
    defaultDisappearingSeconds: asDisappearingTimer(readNum(raw, "defaultDisappearingSeconds") ?? base.defaultDisappearingSeconds),
    phoneNumberSharing: share === "everybody" || share === "contacts" || share === "nobody" ? share : base.phoneNumberSharing,
  }
}

export function wipePersistedState(storage: SignalBackendStorage | undefined): Promise<void> {
  if (storage?.stateFile === undefined) return Promise.resolve()
  const targetFile = storage.stateFile
  const prior = fileWriteQueues.get(targetFile) ?? Promise.resolve()
  const run = prior.catch(() => undefined).then(async () => {
    await rm(targetFile, { force: true }).catch(() => undefined)
    await rm(`${targetFile}.tmp`, { force: true }).catch(() => undefined)
  })
  const tracked = run.catch(() => undefined).finally(() => {
    if (fileWriteQueues.get(targetFile) === tracked) fileWriteQueues.delete(targetFile)
  })
  fileWriteQueues.set(targetFile, tracked)
  return run
}
