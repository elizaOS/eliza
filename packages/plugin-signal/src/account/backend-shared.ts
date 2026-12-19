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

const HTTP_DATE_PATTERNS = [
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/,
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/,
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/,
] as const
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function httpDateMs(value: string, nowMs: number): number | undefined {
  for (const [index, pattern] of HTTP_DATE_PATTERNS.entries()) {
    const matched = pattern.exec(value)
    if (matched === null) continue
    const weekday = matched[1] ?? ""
    const day = Number(index === 2 ? matched[3] : matched[2])
    const month = MONTH_NAMES.indexOf((index === 2 ? matched[2] : matched[3]) ?? "")
    const rawYear = (index === 2 ? matched[7] : matched[4]) ?? ""
    const hours = Number(index === 2 ? matched[4] : matched[5])
    const minutes = Number(index === 2 ? matched[5] : matched[6])
    const seconds = Number(index === 2 ? matched[6] : matched[7])
    // RFC 9110 permits second 60 only as a leap second, 23:59:60.
    const leapSecond = hours === 23 && minutes === 59 && seconds === 60
    if (month < 0 || day < 1 || hours > 23 || minutes > 59 || (seconds > 59 && !leapSecond)) return undefined
    let year = Number(rawYear)
    if (rawYear.length === 2) {
      const horizon = new Date(nowMs)
      horizon.setUTCFullYear(horizon.getUTCFullYear() + 50)
      year += Math.floor(horizon.getUTCFullYear() / 100) * 100
      if (Date.UTC(year, month, day, hours, minutes, seconds) > horizon.getTime()) year -= 100
    }
    // Date.UTC rolls 23:59:60 to 00:00:00 the next day; validate the named
    // calendar date and weekday at 23:59:59 so the roll cannot mask either.
    const epochMs = Date.UTC(year, month, day, hours, minutes, seconds)
    const parsed = new Date(leapSecond ? epochMs - 1000 : epochMs)
    const valid = parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month && parsed.getUTCDate() === day
      && DAY_NAMES[parsed.getUTCDay()] === weekday.slice(0, 3)
    return valid && Number.isSafeInteger(epochMs) ? epochMs : undefined
  }
  return undefined
}

export function parseRetryAfterSeconds(raw: string | null, nowMs: number): number | undefined {
  const value = raw?.trim() ?? ""
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds) && seconds <= Math.floor(Number.MAX_SAFE_INTEGER / 1000) ? seconds : undefined
  }
  const atMs = httpDateMs(value, nowMs)
  if (atMs === undefined) return undefined
  return Math.max(0, Math.ceil((atMs - nowMs) / 1000))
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
  filtered.sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1))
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
