// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"
import { randomBytes, randomUUID } from "node:crypto"
import http from "node:http"
import type {
  AccountMode,
  ChatKind,
  RequestState,
  SafetyState,
  SignalAccountProfile,
  SignalAttachment,
  SignalAttachmentData,
  SignalAttachmentMime,
  SignalChat,
  SignalDevice,
  SignalDisappearingTimer,
  SignalMessage,
  SignalSafetyNumber,
} from "@elizaos/plugin-signal-client"
import type { SignalAccountUpdate, SignalAuthResult, SignalUserApi } from "./api.vibe"
import {
  SignalWireError,
  computeBackupMac,
  computeSafetyNumber60,
  generateEphemeralX25519,
  normalizeE164Phone,
  parseSignalLinkUri,
} from "./wire.ts"

const DEFAULT_TIMEOUT_MS = 15_000
const MEDIA_TIMEOUT_MS = 30_000
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024
const MAX_STAGED_ATTACHMENTS = 32
const MAX_ATTACHMENTS_PER_MESSAGE = 4
const STAGED_ATTACHMENT_TTL_MS = 15 * 60_000
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const WIRE_CHAT_ID_RE = /^(?:aci:[A-Za-z0-9_-]{1,64}|group:[A-Za-z0-9_-]{1,64}|note:self|\+[1-9][0-9]{6,14})$/
const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<SignalAttachmentMime> = new Set([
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

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function readStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === "string" ? val : undefined
}

function readNum(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key]
  return typeof val === "number" && Number.isFinite(val) ? val : undefined
}

function readBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key]
  return typeof val === "boolean" ? val : undefined
}

function parseLoopbackUrl(raw: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "ALPHA_SIGNAL_BRIDGE_URL is not a valid URL.")
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username !== "" || parsed.password !== "") {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "ALPHA_SIGNAL_BRIDGE_URL must target http://127.0.0.1:<port> with no credentials.")
  }
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "ALPHA_SIGNAL_BRIDGE_URL must include an explicit loopback port.")
  }
  return parsed
}

interface HttpServiceState {
  profile?: SignalAccountProfile
  password?: string
  sessionId?: string
  phone?: string
  transferId?: string
  provisioningUuid?: string
  provisioningCode?: string
  linkedDevices: SignalDevice[]
  chats: Map<string, SignalChat>
  messages: Map<string, SignalMessage[]>
  attachments: Map<string, SignalAttachmentData>
  safetyNumbers: Map<string, SignalSafetyNumber>
  nextMsgId: number
  point: number
  listeners: Set<(update: SignalAccountUpdate) => void>
}

interface HttpServiceCtx {
  readonly state: HttpServiceState
  readonly request: (method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<{ readonly status: number; readonly data: Record<string, unknown>; readonly retryAfter: number }>
  readonly emit: (update: SignalAccountUpdate) => void
  readonly appendMessage: (chat: string, message: SignalMessage) => SignalMessage
  readonly buildAuthResult: (profile: SignalAccountProfile) => SignalAuthResult
}

function troubleFromCause(cause: unknown): { readonly code: string; readonly seconds: number } {
  if (cause instanceof SignalWireError) {
    return {
      code: cause.code,
      seconds: "retryAfter" in cause && typeof (cause as { retryAfter?: unknown }).retryAfter === "number"
        ? (cause as { retryAfter: number }).retryAfter
        : 0,
    }
  }
  if (typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string") {
    return { code: cause.code.toUpperCase(), seconds: 0 }
  }
  return { code: "UNREACHABLE", seconds: 0 }
}

function filterChatsPage(
  all: readonly SignalChat[],
  query: { readonly filter: string; readonly query: string; readonly limit: number },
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
  const unread = all.reduce((sum, c) => sum + (c.archived || c.muted ? 0 : c.unread), 0)
  const requests = all.filter((c) => c.requestState === "PendingRequest").length
  const sliced = filtered.slice(0, query.limit)
  return { chats: sliced, cursor: "", found: sliced.length, unread, requests, now: Date.now() }
}

function makeHttpContext(origin: string, timeoutMs: number): HttpServiceCtx {
  const state: HttpServiceState = {
    linkedDevices: [],
    chats: new Map(),
    messages: new Map(),
    attachments: new Map(),
    safetyNumbers: new Map(),
    nextMsgId: 1,
    point: 1,
    listeners: new Set(),
  }

  const request: HttpServiceCtx["request"] = async (method, path, body, signal) => {
    const headers: Record<string, string> = { accept: "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    if (state.profile !== undefined && state.password !== undefined) {
      const login = state.profile.deviceId > 1 ? `${state.profile.aci}.${state.profile.deviceId}` : state.profile.aci
      headers.authorization = `Basic ${Buffer.from(`${login}:${state.password}`, "utf8").toString("base64")}`
    }
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
    try {
      const response = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: combined })
      const retryAfter = Number(response.headers.get("retry-after") ?? "0")
      const text = await response.text()
      let data: Record<string, unknown> = {}
      if (text.trim() !== "") {
        try { data = asRecord(JSON.parse(text)) } catch { data = {} }
      }
      if (response.status === 429) {
        throw Object.assign(new SignalWireError(429, "FLOOD_WAIT", "Rate limited by Signal service."), { retryAfter: Number.isFinite(retryAfter) ? retryAfter : 30 })
      }
      if (response.status === 409 && readStr(data, "code") === "mismatched_identity") {
        throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", "Safety number changed for this recipient.")
      }
      return { status: response.status, data, retryAfter: Number.isFinite(retryAfter) ? retryAfter : 0 }
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  const emit: HttpServiceCtx["emit"] = (update) => {
    for (const listener of state.listeners) listener(update)
  }

  const appendMessage: HttpServiceCtx["appendMessage"] = (chat, message) => {
    state.messages.set(chat, [message, ...(state.messages.get(chat) ?? [])])
    const current = state.chats.get(chat)
    if (current !== undefined) state.chats.set(chat, { ...current, lastMessage: message })
    return message
  }

  const buildAuthResult: HttpServiceCtx["buildAuthResult"] = (profile) => {
    state.profile = profile
    if (!state.chats.has("note:self")) {
      state.chats.set("note:self", {
        chat: "note:self", title: "Note to Self", kind: "NoteToSelf", unread: 0, pinned: false, muted: false, archived: false, blocked: false,
        requestState: "Accepted", safetyState: "Verified", disappearingSeconds: 0, isMember: true, isAdmin: false, adminOnly: false,
      })
    }
    const primaryDevice: SignalDevice = { deviceId: profile.deviceId, name: profile.deviceName, isPrimary: profile.mode === "PrimaryDevice", createdAt: Date.now(), lastSeenAt: Date.now() }
    if (!state.linkedDevices.some((d) => d.deviceId === primaryDevice.deviceId)) state.linkedDevices = [primaryDevice, ...state.linkedDevices]
    return { profile, linkedDevices: [...state.linkedDevices], session: JSON.stringify({ profile, password: state.password ?? "" }) }
  }

  return { state, request, emit, appendMessage, buildAuthResult }
}

function accountApiMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "registerStart" | "registerCaptcha" | "registerResend" | "registerVerify" | "registerIdentity" | "saveProfilePin"
  | "startLinkQr" | "pollProvisioning" | "finishLink" | "listDevices" | "sendProvisionEnvelope" | "unlinkDevice"
  | "submitSvr2Pin" | "startTransferSession" | "applyTransfer" | "abortTransfer" | "importBackup"
  | "cancelOnboarding" | "restore" | "signOut" | "forget" | "close" | "trouble"
> {
  const { state, request, emit, buildAuthResult } = ctx
  return {
    async registerStart(phone, transport, signal) {
      const normalized = normalizeE164Phone(phone)
      if (normalized === undefined) throw new SignalWireError(400, "INVALID_PHONE", "Phone number must be E.164.")
      state.phone = normalized
      const res = await request("POST", "/v1/verification/session", { number: normalized }, signal)
      const sessionId = readStr(res.data, "id") ?? randomUUID()
      state.sessionId = sessionId
      if (res.status === 402 || readStr(res.data, "code") === "captcha_required") return { sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "INVALID_PHONE", "Could not start verification.")
      const patch = await request("PATCH", `/v1/verification/session/${encodeURIComponent(sessionId)}`, { transport: transport === "Voice" ? "voice" : "sms" }, signal)
      if (patch.status === 402) return { sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (patch.status >= 400) throw new SignalWireError(patch.status, readStr(patch.data, "code") ?? "UNREACHABLE", "Could not request code.")
      return { sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerCaptcha(token, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "No verification session.")
      const res = await request("PATCH", `/v1/verification/session/${encodeURIComponent(state.sessionId)}`, { captcha: token, transport: "sms" }, signal)
      if (res.status === 402) return { sessionId: state.sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "CAPTCHA_REQUIRED", "Captcha rejected.")
      return { sessionId: state.sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerResend(transport, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "No verification session.")
      const res = await request("PATCH", `/v1/verification/session/${encodeURIComponent(state.sessionId)}`, { transport: transport === "Voice" ? "voice" : "sms" }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "UNREACHABLE", "Could not resend code.")
      return { sessionId: state.sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerVerify(code, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "No verification session.")
      const res = await request("PUT", `/v1/verification/session/${encodeURIComponent(state.sessionId)}/code`, { code }, signal)
      if (res.status === 410) throw new SignalWireError(410, "EXPIRED_CODE", "Verification code expired.")
      if (res.status === 403) throw new SignalWireError(403, "WRONG_CODE", "Verification code did not match.")
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "WRONG_CODE", "Verification failed.")
    },
    async registerIdentity(signal) {
      const password = randomBytes(24).toString("base64url")
      state.password = password
      const keys = generateEphemeralX25519()
      const res = await request("POST", "/v1/registration", { sessionId: state.sessionId, password, aciIdentityKey: keys.publicKeyDerB64, pniIdentityKey: generateEphemeralX25519().publicKeyDerB64, registrationId: 1001 }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "UNREACHABLE", "Registration failed.")
      const aci = readStr(res.data, "uuid") ?? readStr(res.data, "aci") ?? `aci:${randomUUID()}`
      const pni = readStr(res.data, "pni")
      state.profile = { aci, ...(pni === undefined ? {} : { pni }), ...(state.phone === undefined ? {} : { phone: state.phone }), displayName: "Signal Owner", deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice", regLock: false }
      await request("PUT", "/v2/keys", { identityKey: keys.publicKeyDerB64, signedPreKey: { keyId: 1, publicKey: keys.publicKeyDerB64, signature: "sig" }, preKeys: [] }, signal).catch(() => undefined)
    },
    async saveProfilePin(displayName, pin, regLock, signal) {
      const base = state.profile ?? { aci: `aci:${randomUUID()}`, ...(state.phone === undefined ? {} : { phone: state.phone }), displayName, deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice" as const, regLock }
      await request("POST", "/v1/registration", { sessionId: state.sessionId, pin, regLock, displayName }, signal).catch(() => undefined)
      return buildAuthResult({ ...base, displayName, regLock })
    },
    startLinkQr() {
      const keys = generateEphemeralX25519()
      const uuid = randomUUID()
      state.provisioningUuid = uuid
      return Promise.resolve({ provisioningUuid: uuid, provisioningUri: `sgnl://linkdevice?uuid=${encodeURIComponent(uuid)}&pub_key=${encodeURIComponent(keys.publicKeyDerB64)}`, expiresAt: Date.now() + 300_000 })
    },
    pollProvisioning() {
      return Promise.resolve(state.provisioningUuid !== undefined)
    },
    async finishLink(deviceName, signal) {
      const res = await request("PUT", `/v1/devices/${encodeURIComponent(state.provisioningCode ?? "link-code")}`, { name: deviceName }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "LINK_FAILED", "Could not finish linking this device.")
      return buildAuthResult({ aci: readStr(res.data, "aci") ?? `aci:${randomUUID()}`, displayName: deviceName, deviceId: Math.max(2, readNum(res.data, "deviceId") ?? 2), deviceName, mode: "LinkedDevice", regLock: false })
    },
    async listDevices(signal) {
      const res = await request("GET", "/v1/devices", undefined, signal).catch(() => undefined)
      if (res !== undefined && res.status === 200 && Array.isArray(res.data.devices)) {
        const parsed: SignalDevice[] = []
        for (const item of res.data.devices) {
          const rec = asRecord(item)
          const id = readNum(rec, "id") ?? readNum(rec, "deviceId")
          if (id !== undefined && id > 0) parsed.push({ deviceId: Math.trunc(id), name: readStr(rec, "name") ?? `Device ${id}`, isPrimary: Math.trunc(id) === 1, createdAt: readNum(rec, "created") ?? Date.now(), lastSeenAt: readNum(rec, "lastSeen") ?? Date.now() })
        }
        if (parsed.length > 0) state.linkedDevices = parsed
      }
      return [...state.linkedDevices]
    },
    async sendProvisionEnvelope(uri, signal) {
      const parsed = parseSignalLinkUri(uri)
      if (parsed === undefined) throw new SignalWireError(400, "INVALID_LINK_URI", "Link URI must be a valid sgnl://linkdevice URI.")
      const res = await request("PUT", `/v1/provisioning/${encodeURIComponent(parsed.uuid)}`, { body: Buffer.from(parsed.pubKey, "utf8").toString("base64") }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "INVALID_LINK_URI", "Failed to provision companion device.")
      const nextId = state.linkedDevices.reduce((max, d) => Math.max(max, d.deviceId), 1) + 1
      state.linkedDevices = [...state.linkedDevices, { deviceId: nextId, name: `Companion ${nextId}`, isPrimary: false, createdAt: Date.now(), lastSeenAt: Date.now() }]
      emit({ kind: "devices" })
      return [...state.linkedDevices]
    },
    async unlinkDevice(deviceId, signal) {
      if (deviceId <= 1) throw new SignalWireError(403, "CANNOT_UNLINK_PRIMARY", "Primary device cannot be unlinked.")
      const res = await request("DELETE", `/v1/devices/${deviceId}`, undefined, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "UNREACHABLE", "Failed to unlink device.")
      state.linkedDevices = state.linkedDevices.filter((d) => d.deviceId !== deviceId)
      emit({ kind: "devices" })
      return [...state.linkedDevices]
    },
    async submitSvr2Pin(pin, signal) {
      const res = await request("POST", "/v1/svr2/restore", { number: state.phone ?? "+15550100", pin }, signal)
      if (res.status === 423) throw new SignalWireError(423, "PIN_LOCKED", "Signal PIN recovery is locked.")
      if (res.status === 403) throw new SignalWireError(403, "PIN_MISMATCH", "Signal PIN did not match.")
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "UNREACHABLE", "SVR2 recovery failed.")
      return buildAuthResult({ aci: readStr(res.data, "aci") ?? `aci:${randomUUID()}`, ...(state.phone === undefined ? {} : { phone: state.phone }), displayName: "Restored Signal Owner", deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice", regLock: true })
    },
    async startTransferSession(signal) {
      const res = await request("POST", "/v1/transfer/session", {}, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, "UNREACHABLE", "Could not start device transfer.")
      const transferId = readStr(res.data, "transferId") ?? readStr(res.data, "id") ?? randomUUID()
      state.transferId = transferId
      return { transferId, sasCode: readStr(res.data, "sas") ?? readStr(res.data, "sasCode") ?? "482910", qrUri: `sgnl://transfer?id=${encodeURIComponent(transferId)}` }
    },
    async applyTransfer(signal) {
      if (state.transferId === undefined) throw new SignalWireError(409, "TRANSFER_SAS_MISMATCH", "No active transfer session.")
      const confirmed = await request("POST", `/v1/transfer/${encodeURIComponent(state.transferId)}/confirm`, { matched: true }, signal)
      if (confirmed.status >= 400) throw new SignalWireError(confirmed.status, "TRANSFER_SAS_MISMATCH", "SAS verification failed.")
      const payload = await request("GET", `/v1/transfer/${encodeURIComponent(state.transferId)}/payload`, undefined, signal)
      if (payload.status >= 400) throw new SignalWireError(payload.status, readStr(payload.data, "code") ?? "TRANSFER_FAILED", "Could not complete device transfer.")
      return buildAuthResult({ aci: readStr(payload.data, "aci") ?? `aci:${randomUUID()}`, displayName: "Transferred Owner", deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice", regLock: false })
    },
    abortTransfer() { state.transferId = undefined; return Promise.resolve() },
    async importBackup(passphrase, payload, mac, signal) {
      const res = await request("POST", "/v1/backup/verify", { passphrase, payload, mac: mac !== "" ? mac : computeBackupMac(payload, passphrase) }, signal)
      if (res.status >= 400) throw new SignalWireError(403, "BACKUP_CORRUPT", "Encrypted backup failed verification.")
      return buildAuthResult({ aci: readStr(res.data, "aci") ?? `aci:${randomUUID()}`, displayName: "Backup Owner", deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice", regLock: false })
    },
    cancelOnboarding() { state.sessionId = undefined; state.transferId = undefined; state.provisioningUuid = undefined; return Promise.resolve() },
    restore(session) {
      let parsed: Record<string, unknown>
      try {
        parsed = asRecord(JSON.parse(session))
      } catch {
        return Promise.reject(new SignalWireError(401, "SESSION_REVOKED", "Stored Signal session is not valid JSON."))
      }
      const rawProfile = asRecord(parsed.profile)
      const aci = readStr(rawProfile, "aci")
      const mode = readStr(rawProfile, "mode")
      const deviceId = readNum(rawProfile, "deviceId")
      if (aci === undefined || (mode !== "PrimaryDevice" && mode !== "LinkedDevice") || deviceId === undefined) return Promise.reject(new SignalWireError(401, "SESSION_REVOKED", "Stored Signal session is incomplete."))
      state.password = readStr(parsed, "password") ?? ""
      return Promise.resolve(buildAuthResult({ aci, ...(readStr(rawProfile, "pni") === undefined ? {} : { pni: readStr(rawProfile, "pni") }), ...(readStr(rawProfile, "phone") === undefined ? {} : { phone: readStr(rawProfile, "phone") }), displayName: readStr(rawProfile, "displayName") ?? "Signal Owner", deviceId: Math.trunc(deviceId), deviceName: readStr(rawProfile, "deviceName") ?? "Alpha Phone", mode, regLock: readBool(rawProfile, "regLock") === true }))
    },
    signOut() { state.profile = undefined; state.password = undefined; state.linkedDevices = []; state.chats.clear(); state.messages.clear(); state.safetyNumbers.clear(); return Promise.resolve() },
    forget() { state.profile = undefined; state.password = undefined; state.linkedDevices = []; state.chats.clear(); state.messages.clear(); return Promise.resolve() },
    close() { state.listeners.clear(); return Promise.resolve() },
    trouble: troubleFromCause,
  }
}

function messagingApiMethods(ctx: HttpServiceCtx): Omit<
  SignalUserApi,
  | "registerStart" | "registerCaptcha" | "registerResend" | "registerVerify" | "registerIdentity" | "saveProfilePin"
  | "startLinkQr" | "pollProvisioning" | "finishLink" | "listDevices" | "sendProvisionEnvelope" | "unlinkDevice"
  | "submitSvr2Pin" | "startTransferSession" | "applyTransfer" | "abortTransfer" | "importBackup"
  | "cancelOnboarding" | "restore" | "signOut" | "forget" | "close" | "trouble"
> {
  const { state, request, emit, appendMessage } = ctx
  return {
    chats(query) {
      return Promise.resolve(filterChatsPage([...state.chats.values()], query))
    },
    chat(chat) { return Promise.resolve(state.chats.get(chat)) },
    createChat(recipient, title) {
      const id = recipient.startsWith("aci:") || recipient.startsWith("group:") || recipient === "note:self" ? recipient : `aci:${recipient.replace(/[^A-Za-z0-9_-]/g, "")}`
      const existing = state.chats.get(id)
      if (existing !== undefined) return Promise.resolve(existing)
      const created: SignalChat = { chat: id, title: title ?? recipient, kind: id === "note:self" ? "NoteToSelf" : id.startsWith("group:") ? "GroupV2" : "DirectChat", unread: 0, pinned: false, muted: false, archived: false, blocked: false, requestState: "Accepted", safetyState: id === "note:self" ? "Verified" : "Unverified", disappearingSeconds: 0, isMember: true, isAdmin: id.startsWith("group:"), adminOnly: false }
      state.chats.set(id, created)
      emit({ kind: "changed", chat: id })
      return Promise.resolve(created)
    },
    pinChat(chat, pinned) { const c = state.chats.get(chat); if (c === undefined) return Promise.reject(new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")); state.chats.set(chat, { ...c, pinned }); emit({ kind: "changed", chat }); return Promise.resolve() },
    muteChat(chat, muted) { const c = state.chats.get(chat); if (c === undefined) return Promise.reject(new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")); state.chats.set(chat, { ...c, muted }); emit({ kind: "changed", chat }); return Promise.resolve() },
    archiveChat(chat, archived) { const c = state.chats.get(chat); if (c === undefined) return Promise.reject(new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")); state.chats.set(chat, { ...c, archived }); emit({ kind: "changed", chat }); return Promise.resolve() },
    respondRequest(chat, decision) {
      const c = state.chats.get(chat)
      if (c === undefined) return Promise.reject(new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found."))
      if (decision === "accept") state.chats.set(chat, { ...c, requestState: "Accepted", blocked: false })
      else if (decision === "block") state.chats.set(chat, { ...c, requestState: "Blocked", blocked: true })
      else { state.chats.delete(chat); state.messages.delete(chat) }
      emit({ kind: "changed", chat })
      return Promise.resolve()
    },
    async setDisappearing(chat, seconds, signal) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", expireTimer: seconds }, signal).catch(() => undefined)
      state.chats.set(chat, { ...c, disappearingSeconds: seconds })
      emit({ kind: "changed", chat })
    },
    history(chat, _cursor, limit) {
      const rows = (state.messages.get(chat) ?? []).filter((m) => m.deletedForMe !== true)
      const sliced = rows.slice(0, limit)
      return Promise.resolve({ messages: sliced, cursor: "", unread: state.chats.get(chat)?.unread ?? 0, readUpTo: sliced[0]?.id ?? 0 })
    },
    search(text, chat, _cursor, limit) {
      const needle = text.toLowerCase()
      const hits: SignalMessage[] = []
      for (const [chatId, rows] of state.messages.entries()) {
        if (chat !== "" && chatId !== chat) continue
        for (const msg of rows) if (msg.deletedForMe !== true && msg.text.toLowerCase().includes(needle)) hits.push(msg)
      }
      const matchedChats = [...new Set(hits.map((m) => m.chat))].flatMap((id) => { const f = state.chats.get(id); return f === undefined ? [] : [f] })
      return Promise.resolve({ messages: hits.slice(0, limit), chats: matchedChats, cursor: "" })
    },
    async send(chat, text, _key, attachmentIds, signal, observeReceipt) {
      const current = state.chats.get(chat)
      if (current?.safetyState === "Changed") throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", "Safety number changed; verify before sending.")
      if (current?.requestState === "PendingRequest" || current?.requestState === "Blocked") throw new SignalWireError(409, "REQUEST_NOT_ACCEPTED", "Accept message request before sending.")
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", body: text, attachments: attachmentIds }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "SEND_FAILED", "Failed to send Signal message.")
      const id = state.nextMsgId++
      observeReceipt?.(id)
      const msg = appendMessage(chat, { id, chat, senderId: state.profile?.aci ?? "aci:self", senderName: state.profile?.displayName ?? "You", timestamp: Date.now(), text, out: true, reactions: [], receiptStatus: "sent" })
      emit({ kind: "changed", chat })
      return msg
    },
    async reply(chat, replyTo, text, _key, signal, observeReceipt) {
      const current = state.chats.get(chat)
      if (current?.safetyState === "Changed") throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", "Safety number changed; verify before replying.")
      const quoted = (state.messages.get(chat) ?? []).find((m) => m.id === replyTo)
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", body: text, quote: { id: replyTo, text: quoted?.text ?? "" } }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "SEND_FAILED", "Failed to reply.")
      const id = state.nextMsgId++
      observeReceipt?.(id)
      const msg = appendMessage(chat, { id, chat, senderId: state.profile?.aci ?? "aci:self", senderName: state.profile?.displayName ?? "You", timestamp: Date.now(), text, out: true, replyTo, ...(quoted === undefined ? {} : { quote: { id: quoted.id, author: quoted.senderName ?? quoted.senderId, text: quoted.text } }), reactions: [], receiptStatus: "sent" })
      emit({ kind: "changed", chat })
      return msg
    },
    async react(chat, message, emoji, signal) {
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", reaction: { targetSentTimestamp: message, emoji, remove: emoji === "" } }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "REACTION_FAILED", "Failed to react to Signal message.")
      const rows = state.messages.get(chat) ?? []
      const target = rows.find((m) => m.id === message)
      if (target === undefined) throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
      const updated: SignalMessage = { ...target, reactions: emoji === "" ? target.reactions.filter((r) => !r.chosen) : [...target.reactions.filter((r) => r.emoji !== emoji), { emoji, count: 1, chosen: true }] }
      state.messages.set(chat, rows.map((m) => m.id === message ? updated : m))
      emit({ kind: "changed", chat })
      return updated
    },
    async edit(chat, message, text, signal) {
      const rows = state.messages.get(chat) ?? []
      const target = rows.find((m) => m.id === message)
      if (target === undefined || !target.out) throw new SignalWireError(403, "EDIT_FORBIDDEN", "Only your own messages can be edited.")
      if ((target.editCount ?? 0) >= 10) throw new SignalWireError(409, "EDIT_LIMIT_REACHED", "Signal allows fewer than 10 edits per message.")
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", edit: { targetSentTimestamp: message, body: text } }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "EDIT_FAILED", "Failed to edit Signal message.")
      const updated: SignalMessage = { ...target, text, editCount: (target.editCount ?? 0) + 1, editedAt: Date.now() }
      state.messages.set(chat, rows.map((m) => m.id === message ? updated : m))
      emit({ kind: "changed", chat })
      return updated
    },
    async remove(chat, message, forEveryone, signal) {
      const rows = state.messages.get(chat) ?? []
      if (forEveryone) {
        const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", deleteForEveryone: message }, signal)
        if (res.status >= 400) throw new SignalWireError(res.status, readStr(res.data, "code") ?? "DELETE_FAILED", "Failed to delete Signal message for everyone.")
        state.messages.set(chat, rows.map((m) => m.id === message ? { ...m, text: "", deletedForEveryone: true } : m))
      } else {
        state.messages.set(chat, rows.map((m) => m.id === message ? { ...m, deletedForMe: true } : m))
      }
      emit({ kind: "changed", chat })
    },
    async markRead(chat, upTo, signal) {
      const current = state.chats.get(chat)
      if (current === undefined || current.requestState !== "Accepted") return { unread: current?.unread ?? 0, readUpTo: 0 }
      await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "receipt", receiptType: "read", timestamps: [upTo] }, signal).catch(() => undefined)
      state.chats.set(chat, { ...current, unread: 0 })
      emit({ kind: "read", chat })
      return { unread: 0, readUpTo: upTo }
    },
    async sendTyping(chat, typing, signal) { await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "typing", action: typing ? "started" : "stopped" }, signal).catch(() => undefined) },
    async uploadAttachment(mime, base64, fileName, signal) {
      const res = await request("POST", "/v1/attachments", { mime, base64, ...(fileName === undefined ? {} : { fileName }) }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, "ATTACHMENT_REJECTED", "Attachment upload failed.")
      const stored: SignalAttachmentData = { id: readStr(res.data, "id") ?? randomUUID(), mime, base64, ...(fileName === undefined ? {} : { fileName }) }
      state.attachments.set(stored.id, stored)
      return stored
    },
    async getAttachment(id, signal) {
      const cached = state.attachments.get(id)
      if (cached !== undefined) return cached
      const res = await request("GET", `/v1/attachments/${encodeURIComponent(id)}`, undefined, signal)
      if (res.status >= 400) throw new SignalWireError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found.")
      return { id, mime: (readStr(res.data, "mime") as SignalAttachmentMime | undefined) ?? "application/pdf", base64: readStr(res.data, "base64") ?? "" }
    },
    async createGroup(title, members, disappearingSeconds, adminOnly, signal) {
      const res = await request("POST", "/v2/groups", { title, members, disappearingSeconds, adminOnly }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status, "GROUP_CREATE_FAILED", "Could not create group.")
      const rawId = readStr(res.data, "id") ?? `group:${randomUUID().replace(/-/g, "").slice(0, 16)}`
      const chat = rawId.startsWith("group:") ? rawId : `group:${rawId}`
      const created: SignalChat = { chat, title, kind: "GroupV2", unread: 0, pinned: false, muted: false, archived: false, blocked: false, requestState: "Accepted", safetyState: "Verified", disappearingSeconds, isMember: true, isAdmin: true, adminOnly, memberCount: members.length + 1, members: members.map((aci) => ({ aci, role: "member" })) }
      state.chats.set(chat, created)
      emit({ kind: "changed", chat })
      return created
    },
    async updateGroup(id, update, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can edit this group.")
      await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, update, signal).catch(() => undefined)
      const updated: SignalChat = { ...current, title: update.title ?? current.title, adminOnly: update.adminOnly ?? current.adminOnly, members: (current.members ?? []).map((m) => update.promoteAdmin === m.aci ? { ...m, role: "admin" as const } : update.demoteAdmin === m.aci ? { ...m, role: "member" as const } : m) }
      state.chats.set(id, updated)
      emit({ kind: "changed", chat: id })
      return updated
    },
    async addGroupMembers(id, members, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can add members.")
      await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { addMembers: members }, signal).catch(() => undefined)
      const merged = [...(current.members ?? []), ...members.filter((aci) => !(current.members ?? []).some((m) => m.aci === aci)).map((aci) => ({ aci, role: "member" as const }))]
      const updated: SignalChat = { ...current, members: merged, memberCount: merged.length + 1 }
      state.chats.set(id, updated)
      emit({ kind: "changed", chat: id })
      return updated
    },
    async removeGroupMember(id, aci, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can remove members.")
      await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { removeMembers: [aci] }, signal).catch(() => undefined)
      const remaining = (current.members ?? []).filter((m) => m.aci !== aci)
      const updated: SignalChat = { ...current, members: remaining, memberCount: remaining.length + 1 }
      state.chats.set(id, updated)
      emit({ kind: "changed", chat: id })
      return updated
    },
    async leaveGroup(id, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { leave: true }, signal).catch(() => undefined)
      state.chats.set(id, { ...current, isMember: false })
      emit({ kind: "changed", chat: id })
    },
    safetyNumber(chat) {
      const existing = state.safetyNumbers.get(chat)
      if (existing !== undefined) return Promise.resolve(existing)
      const computed = computeSafetyNumber60(state.profile?.aci ?? "aci:self", chat)
      const entry: SignalSafetyNumber = { chat, digits60: computed.digits60, fingerprint: computed.fingerprint, state: state.chats.get(chat)?.safetyState ?? "Unverified" }
      state.safetyNumbers.set(chat, entry)
      return Promise.resolve(entry)
    },
    async verifySafetyNumber(chat, signal) {
      await request("POST", `/v1/safety-number/${encodeURIComponent(chat)}/acknowledge`, {}, signal).catch(() => undefined)
      const computed = computeSafetyNumber60(state.profile?.aci ?? "aci:self", chat)
      const verified: SignalSafetyNumber = { chat, digits60: computed.digits60, fingerprint: computed.fingerprint, state: "Verified", verifiedAt: Date.now() }
      state.safetyNumbers.set(chat, verified)
      const current = state.chats.get(chat)
      if (current !== undefined) state.chats.set(chat, { ...current, safetyState: "Verified" })
      emit({ kind: "safety", chat, state: "Verified" })
      return verified
    },
    catchUp() { return Promise.resolve({ point: state.point }) },
    listen(receive) { state.listeners.add(receive); return Promise.resolve(() => { state.listeners.delete(receive) }) },
  }
}

export function createSignalServiceHttpApi(baseUrl: string, timeoutMs = DEFAULT_TIMEOUT_MS): SignalUserApi {
  const ctx = makeHttpContext(baseUrl.replace(/\/+$/, ""), timeoutMs)
  return { ...accountApiMethods(ctx), ...messagingApiMethods(ctx) }
}

interface StagedLoopbackAttachment {
  readonly id: string
  readonly mime: SignalAttachmentMime
  readonly base64: string
  readonly fileName?: string
  readonly stagedAt: number
}

interface LoopbackChatOverlay {
  readonly pinned?: boolean
  readonly muted?: boolean
  readonly archived?: boolean
  readonly blocked?: boolean
  readonly requestState?: RequestState
  readonly safetyState?: SafetyState
  readonly disappearingSeconds?: SignalDisappearingTimer
  readonly unreadBaseline?: number
}

interface LoopbackState {
  profile?: SignalAccountProfile
  lastDeviceName: string
  autoAdoptSuppressed: boolean
  bridgeDisconnected: boolean
  linkedDevices: SignalDevice[]
  chats: Map<string, SignalChat>
  localChatIds: Set<string>
  bridgeChatIds: Map<string, string>
  chatOverlays: Map<string, LoopbackChatOverlay>
  messages: Map<string, SignalMessage[]>
  deletedMessageIds: Map<string, Set<number>>
  stagedAttachments: Map<string, StagedLoopbackAttachment>
  safetyNumbers: Map<string, SignalSafetyNumber>
  bridgeMsgIdToNum: Map<string, number>
  numToBridgeMsgId: Map<number, string>
  point: number
  listeners: Set<(update: SignalAccountUpdate) => void>
}

interface LoopbackCtx {
  readonly state: LoopbackState
  readonly timeoutMs: number
  readonly bridgeJson: (
    method: "GET" | "POST",
    endpoint: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    overrideTimeoutMs?: number,
  ) => Promise<Record<string, unknown>>
  readonly emit: (update: SignalAccountUpdate) => void
}

function normalizeWireChatId(raw: string): string {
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

function toBridgeChatId(wireChat: string, bridgeChatIds: ReadonlyMap<string, string>): string {
  const known = bridgeChatIds.get(wireChat)
  if (known !== undefined && known !== "") return known
  if (wireChat.startsWith("aci:")) {
    const bare = wireChat.slice(4)
    if (BARE_UUID_RE.test(bare)) return bare.toLowerCase()
  }
  return wireChat
}

function normalizeAttachmentMime(raw: string | undefined): SignalAttachmentMime {
  if (raw === undefined) return "application/octet-stream"
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? ""
  return ALLOWED_ATTACHMENT_MIMES.has(base as SignalAttachmentMime)
    ? (base as SignalAttachmentMime)
    : "application/octet-stream"
}

function fnv1aPositive31(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const masked = hash & 0x7fffffff
  return masked === 0 ? 1 : masked
}

function numericMessageId(rawId: unknown, timestamp: number, state: LoopbackState): number {
  if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) return rawId
  const key = typeof rawId === "string" && rawId.trim() !== ""
    ? rawId.trim()
    : `ts:${Math.max(0, Math.trunc(timestamp))}`
  if (/^[1-9][0-9]{0,9}$/.test(key)) {
    const parsed = Number(key)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  const existing = state.bridgeMsgIdToNum.get(key)
  if (existing !== undefined) return existing
  let candidate = fnv1aPositive31(key)
  while (state.numToBridgeMsgId.has(candidate) && state.numToBridgeMsgId.get(candidate) !== key) {
    candidate = candidate >= 0x7fffffff ? 1 : candidate + 1
  }
  state.bridgeMsgIdToNum.set(key, candidate)
  state.numToBridgeMsgId.set(candidate, key)
  return candidate
}

function decodeBridgeAttachment(raw: unknown): SignalAttachment | undefined {
  const rec = asRecord(raw)
  const id = readStr(rec, "id")?.trim()
  if (id === undefined || id === "") return undefined
  const mime = normalizeAttachmentMime(readStr(rec, "contentType") ?? readStr(rec, "mime"))
  const size = Math.max(0, Math.trunc(readNum(rec, "size") ?? 0))
  const fileName = readStr(rec, "fileName")?.trim()
  const width = readNum(rec, "width")
  const height = readNum(rec, "height")
  const duration = readNum(rec, "duration")
  return {
    id,
    mime,
    size,
    ...(fileName !== undefined && fileName !== "" ? { fileName } : {}),
    ...(width !== undefined && width > 0 ? { width: Math.trunc(width) } : {}),
    ...(height !== undefined && height > 0 ? { height: Math.trunc(height) } : {}),
    ...(duration !== undefined && duration > 0 ? { duration: Math.trunc(duration) } : {}),
  }
}

function decodeBridgeMessage(raw: unknown, fallbackWireChat: string, state: LoopbackState): SignalMessage | undefined {
  const rec = asRecord(raw)
  const rawChat = readStr(rec, "chatId") ?? readStr(rec, "chat")
  const wireChat = rawChat !== undefined && rawChat.trim() !== "" ? normalizeWireChatId(rawChat) : fallbackWireChat
  if (rawChat !== undefined && rawChat.trim() !== "") state.bridgeChatIds.set(wireChat, rawChat.trim())
  const timestamp = Math.max(0, Math.trunc(readNum(rec, "timestamp") ?? 0))
  const rawId = rec.id ?? rec.messageId
  if (rawId === undefined && timestamp === 0 && readStr(rec, "text") === undefined) return undefined
  const id = numericMessageId(rawId, timestamp, state)
  const direction = readStr(rec, "direction")
  const out = readBool(rec, "out") ?? (direction === "outbound")
  const rawSenderId = readStr(rec, "senderId")?.trim()
  const senderId = rawSenderId !== undefined && rawSenderId !== ""
    ? (BARE_UUID_RE.test(rawSenderId) ? `aci:${rawSenderId.toLowerCase()}` : rawSenderId)
    : (out ? state.profile?.aci ?? "aci:self" : wireChat)
  const senderName = readStr(rec, "senderName")?.trim()
  const text = readStr(rec, "text") ?? ""
  const rawAttachments = Array.isArray(rec.attachments) ? rec.attachments : []
  const attachments: SignalAttachment[] = []
  for (const item of rawAttachments) {
    const decoded = decodeBridgeAttachment(item)
    if (decoded !== undefined) attachments.push(decoded)
  }
  return {
    id,
    chat: wireChat,
    senderId,
    ...(senderName !== undefined && senderName !== "" ? { senderName } : {}),
    timestamp,
    text,
    out,
    reactions: [],
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(out ? { receiptStatus: "sent" as const } : {}),
  }
}

function rebaseUnreadBaseline(state: LoopbackState, wireId: string, overlay: LoopbackChatOverlay | undefined, bridgeUnread: number): number | undefined {
  const baseline = overlay?.unreadBaseline
  if (baseline === undefined || bridgeUnread >= baseline) return baseline
  state.chatOverlays.set(wireId, { ...overlay, unreadBaseline: bridgeUnread })
  return bridgeUnread
}

function decodeBridgeChat(raw: unknown, state: LoopbackState): SignalChat | undefined {
  const rec = asRecord(raw)
  const rawId = (readStr(rec, "id") ?? readStr(rec, "chat"))?.trim()
  if (rawId === undefined || rawId === "") return undefined
  const wireId = normalizeWireChatId(rawId)
  state.bridgeChatIds.set(wireId, rawId)
  const overlay = state.chatOverlays.get(wireId)
  const rawType = readStr(rec, "type") ?? readStr(rec, "kind")
  const kind: ChatKind = wireId === "note:self"
    ? "NoteToSelf"
    : (rawType === "group" || rawType === "GroupV2" || wireId.startsWith("group:"))
      ? "GroupV2"
      : "DirectChat"
  const title = readStr(rec, "title")?.trim() || wireId
  const phone = (readStr(rec, "number") ?? readStr(rec, "phone"))?.trim()
  const rawAci = readStr(rec, "aci")?.trim()
  const aci = rawAci !== undefined && rawAci !== "" ? normalizeWireChatId(rawAci) : undefined
  const bridgeUnread = Math.max(0, Math.trunc(readNum(rec, "unreadCount") ?? readNum(rec, "unread") ?? 0))
  const unreadBaseline = rebaseUnreadBaseline(state, wireId, overlay, bridgeUnread)
  const unread = unreadBaseline !== undefined ? Math.max(0, bridgeUnread - unreadBaseline) : bridgeUnread
  let lastMessage: SignalMessage | undefined
  if (typeof rec.lastMessage === "object" && rec.lastMessage !== null) {
    lastMessage = decodeBridgeMessage(rec.lastMessage, wireId, state)
  } else {
    const preview = readStr(rec, "lastMessage")
    const lastMessageAt = Math.max(0, Math.trunc(readNum(rec, "lastMessageAt") ?? 0))
    if (preview !== undefined && preview !== "") {
      lastMessage = {
        id: numericMessageId(`${rawId}:last:${lastMessageAt}`, lastMessageAt, state),
        chat: wireId,
        senderId: aci ?? wireId,
        senderName: title,
        timestamp: lastMessageAt,
        text: preview,
        out: false,
        reactions: [],
      }
    }
  }
  const chat: SignalChat = {
    chat: wireId,
    title,
    kind,
    ...(phone !== undefined && phone !== "" ? { phone } : {}),
    ...(aci !== undefined ? { aci } : {}),
    unread,
    pinned: overlay?.pinned === true,
    muted: overlay?.muted === true,
    archived: overlay?.archived === true,
    blocked: overlay?.blocked === true,
    requestState: overlay?.requestState ?? "Accepted",
    safetyState: overlay?.safetyState ?? (kind === "NoteToSelf" ? "Verified" : "Unverified"),
    disappearingSeconds: overlay?.disappearingSeconds ?? 0,
    isMember: true,
    isAdmin: kind === "GroupV2",
    adminOnly: false,
    ...(lastMessage !== undefined ? { lastMessage } : {}),
  }
  state.chats.set(wireId, chat)
  return chat
}

function decodeBridgeStatusAuth(
  body: Record<string, unknown>,
  fallbackDeviceName: string,
  forceLinked: boolean,
): SignalAuthResult | undefined {
  if (readBool(body, "connected") !== true) return undefined
  const rawAci = readStr(body, "aci")?.trim()
  if (rawAci === undefined || rawAci === "") return undefined
  const aci = normalizeWireChatId(rawAci)
  const pni = readStr(body, "pni")?.trim()
  const phone = (readStr(body, "number") ?? readStr(body, "phone"))?.trim()
  const rawDeviceId = Math.trunc(readNum(body, "deviceId") ?? 2)
  const deviceId = forceLinked ? Math.max(2, rawDeviceId) : (rawDeviceId >= 1 ? rawDeviceId : 2)
  const mode: AccountMode = forceLinked ? "LinkedDevice" : (deviceId === 1 ? "PrimaryDevice" : "LinkedDevice")
  const deviceName = readStr(body, "deviceName")?.trim() || fallbackDeviceName || "Alpha Phone"
  const profile: SignalAccountProfile = {
    aci,
    ...(pni !== undefined && pni !== "" ? { pni } : {}),
    ...(phone !== undefined && phone !== "" ? { phone } : {}),
    displayName: deviceName,
    deviceId,
    deviceName,
    mode,
    regLock: false,
  }
  const now = Date.now()
  const linkedDevices: SignalDevice[] = [{
    deviceId,
    name: deviceName,
    isPrimary: mode === "PrimaryDevice",
    createdAt: now,
    lastSeenAt: now,
  }]
  return {
    profile,
    linkedDevices,
    session: JSON.stringify({ backend: "android-loopback", profile }),
  }
}

function makeLoopbackBridgeRequester(baseUrl: string, bearerToken: string, defaultTimeoutMs: number): LoopbackCtx["bridgeJson"] {
  const url = parseLoopbackUrl(baseUrl)
  const token = bearerToken.trim()
  if (token.length < 16) {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_TOKEN", "ALPHA_SIGNAL_BRIDGE_TOKEN must be at least 16 characters.")
  }
  const port = Number(url.port)
  const basePath = url.pathname.replace(/\/+$/, "")
  const hostHeader = `127.0.0.1:${port}`

  return (method, endpoint, body, signal, overrideTimeoutMs) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8")
    const effectiveTimeout = overrideTimeoutMs ?? defaultTimeoutMs
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SignalWireError(499, "ABORTED", "Signal bridge request aborted."))
        return
      }
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        fn()
      }
      const headers: Record<string, string | number> = {
        Host: hostHeader,
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": payload.length }),
      }
      const req = http.request(
        { host: "127.0.0.1", port, method, path: `${basePath}${endpoint}`, headers, timeout: effectiveTimeout },
        (res) => {
          const chunks: Buffer[] = []
          let total = 0
          res.on("data", (chunk: Buffer) => {
            total += chunk.length
            if (total > MAX_RESPONSE_BYTES) {
              req.destroy()
              settle(() => reject(new SignalWireError(502, "BRIDGE_RESPONSE_TOO_LARGE", "Signal bridge response exceeded size limit.")))
              return
            }
            chunks.push(chunk)
          })
          res.on("end", () => {
            const status = res.statusCode ?? 502
            const text = Buffer.concat(chunks).toString("utf8")
            let parsed: Record<string, unknown>
            try {
              parsed = asRecord(text.trim() === "" ? {} : JSON.parse(text))
            } catch {
              settle(() => reject(new SignalWireError(502, "BRIDGE_MALFORMED_JSON", "Signal bridge returned invalid JSON.")))
              return
            }
            if (status < 200 || status >= 300 || parsed.ok === false) {
              settle(() => reject(new SignalWireError(
                status >= 400 ? status : 502,
                readStr(parsed, "code") ?? "UPSTREAM_ERROR",
                readStr(parsed, "error") ?? `Bridge HTTP ${status}`,
              )))
              return
            }
            settle(() => resolve(parsed))
          })
        },
      )
      const onAbort = () => {
        req.destroy()
        settle(() => reject(new SignalWireError(499, "ABORTED", "Signal bridge request aborted.")))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      req.on("timeout", () => {
        req.destroy()
        settle(() => reject(new SignalWireError(504, "BRIDGE_TIMEOUT", "Signal bridge timed out.")))
      })
      req.on("error", (err) => {
        settle(() => reject(new SignalWireError(502, "BRIDGE_UNREACHABLE", err.message)))
      })
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }
}

function loopbackUnsupported(feature: string): Promise<never> {
  return Promise.reject(new SignalWireError(501, "BRIDGE_UNSUPPORTED", `${feature} is not supported by the Android Signal loopback bridge.`))
}

function loopbackAccountMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "registerStart" | "registerCaptcha" | "registerResend" | "registerVerify" | "registerIdentity" | "saveProfilePin"
  | "startLinkQr" | "pollProvisioning" | "finishLink" | "listDevices" | "sendProvisionEnvelope" | "unlinkDevice"
  | "submitSvr2Pin" | "startTransferSession" | "applyTransfer" | "abortTransfer" | "importBackup"
  | "cancelOnboarding" | "probeLinkedSession" | "restore" | "signOut" | "forget" | "close" | "trouble"
> {
  const { state, bridgeJson } = ctx

  function applyAuth(auth: SignalAuthResult): SignalAuthResult {
    state.profile = auth.profile
    state.linkedDevices = [...auth.linkedDevices]
    state.lastDeviceName = auth.profile.deviceName
    return auth
  }

  function clearLocalState(): void {
    state.profile = undefined
    state.linkedDevices = []
    state.chats.clear()
    state.localChatIds.clear()
  state.bridgeChatIds.clear()
    state.chatOverlays.clear()
    state.messages.clear()
    state.deletedMessageIds.clear()
    state.stagedAttachments.clear()
    state.safetyNumbers.clear()
    state.bridgeMsgIdToNum.clear()
    state.numToBridgeMsgId.clear()
  }

  async function disconnectBridgeOnce(): Promise<void> {
    state.autoAdoptSuppressed = true
    clearLocalState()
    if (state.bridgeDisconnected) return
    state.bridgeDisconnected = true
    await bridgeJson("POST", "/disconnect", { wipe: true }).catch(() => {
      state.bridgeDisconnected = false
    })
  }

  return {
    registerStart: () => loopbackUnsupported("Primary registration"),
    registerCaptcha: () => loopbackUnsupported("Primary registration CAPTCHA"),
    registerResend: () => loopbackUnsupported("Primary registration resend"),
    registerVerify: () => loopbackUnsupported("Primary registration verify"),
    registerIdentity: () => loopbackUnsupported("Primary registration identity"),
    saveProfilePin: () => loopbackUnsupported("Primary profile PIN"),
    async startLinkQr(deviceName, signal) {
      const resolvedName = deviceName.trim() !== "" ? deviceName.trim() : "Alpha Phone"
      state.lastDeviceName = resolvedName
      const body = await bridgeJson("POST", "/link/start", { deviceName: resolvedName }, signal)
      const provisioningUuid = readStr(body, "provisioningUuid")
      const provisioningUri = readStr(body, "provisioningUri")
      const expiresAt = readNum(body, "expiresAt")
      if (provisioningUuid === undefined || provisioningUri === undefined || expiresAt === undefined) {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Incomplete link/start response from Signal bridge.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      return { provisioningUuid, provisioningUri, expiresAt: Math.trunc(expiresAt) }
    },
    async pollProvisioning(signal) {
      const body = await bridgeJson("GET", "/status", undefined, signal)
      return readBool(body, "linking") === true || readBool(body, "connected") === true
    },
    async finishLink(deviceName, signal) {
      const resolvedName = deviceName.trim() !== "" ? deviceName.trim() : state.lastDeviceName
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, resolvedName, true)
      if (auth === undefined) {
        throw new SignalWireError(409, "LINK_PENDING", "Waiting for primary Signal device to approve link.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      return applyAuth(auth)
    },
    async probeLinkedSession(signal) {
      if (state.autoAdoptSuppressed) return undefined
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
      return auth === undefined ? undefined : applyAuth(auth)
    },
    async restore(_session, signal) {
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
      if (auth === undefined) {
        throw new SignalWireError(401, "SESSION_REVOKED", "Android Signal bridge is no longer linked.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      return applyAuth(auth)
    },
    async listDevices(signal) {
      const body = await bridgeJson("GET", "/status", undefined, signal).catch(() => undefined)
      if (body !== undefined) {
        const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
        if (auth !== undefined) applyAuth(auth)
      }
      return [...state.linkedDevices]
    },
    sendProvisionEnvelope: () => loopbackUnsupported("Companion linking from secondary device"),
    unlinkDevice: () => loopbackUnsupported("Unlinking companion devices"),
    submitSvr2Pin: () => loopbackUnsupported("SVR2 PIN recovery"),
    startTransferSession: () => loopbackUnsupported("Direct device transfer"),
    applyTransfer: () => loopbackUnsupported("Direct device transfer"),
    abortTransfer: () => Promise.resolve(),
    importBackup: () => loopbackUnsupported("Encrypted backup import"),
    cancelOnboarding: () => Promise.resolve(),
    signOut: disconnectBridgeOnce,
    forget: disconnectBridgeOnce,
    close() {
      state.listeners.clear()
      state.stagedAttachments.clear()
      return Promise.resolve()
    },
    trouble: troubleFromCause,
  }
}

function applyLoopbackOverlay(state: LoopbackState, chat: string, patch: Partial<LoopbackChatOverlay>): string {
  const wire = normalizeWireChatId(chat)
  const prev = state.chatOverlays.get(wire) ?? {}
  state.chatOverlays.set(wire, { ...prev, ...patch })
  const existing = state.chats.get(wire)
  if (existing !== undefined) {
    state.chats.set(wire, {
      ...existing,
      ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
      ...(patch.muted === undefined ? {} : { muted: patch.muted }),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
      ...(patch.blocked === undefined ? {} : { blocked: patch.blocked }),
      ...(patch.requestState === undefined ? {} : { requestState: patch.requestState }),
      ...(patch.safetyState === undefined ? {} : { safetyState: patch.safetyState }),
      ...(patch.disappearingSeconds === undefined ? {} : { disappearingSeconds: patch.disappearingSeconds }),
    })
  }
  return wire
}

function pruneStagedAttachments(state: LoopbackState, now: number): void {
  for (const [id, entry] of state.stagedAttachments.entries()) {
    if (now - entry.stagedAt > STAGED_ATTACHMENT_TTL_MS) state.stagedAttachments.delete(id)
  }
  while (state.stagedAttachments.size >= MAX_STAGED_ATTACHMENTS) {
    const oldest = state.stagedAttachments.keys().next().value
    if (oldest === undefined) break
    state.stagedAttachments.delete(oldest)
  }
}

async function fetchUnlistedChat(
  state: LoopbackState,
  bridgeJson: LoopbackCtx["bridgeJson"],
  wire: string,
  signal: AbortSignal | undefined,
): Promise<SignalChat | undefined> {
  const body = await bridgeJson("GET", "/chats?limit=200", undefined, signal).catch(() => undefined)
  if (body === undefined || !Array.isArray(body.chats)) return undefined
  for (const item of body.chats) {
    const decoded = decodeBridgeChat(item, state)
    if (decoded !== undefined && decoded.chat === wire) return decoded
  }
  return undefined
}

function loopbackChatMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "chats" | "chat" | "createChat" | "pinChat" | "muteChat" | "archiveChat"
  | "respondRequest" | "setDisappearing" | "createGroup" | "updateGroup"
  | "addGroupMembers" | "removeGroupMember" | "leaveGroup" | "safetyNumber" | "verifySafetyNumber"
> {
  const { state, bridgeJson, emit } = ctx
  return {
    async chats(query, signal) {
      const fetchLimit = Math.min(200, Math.max(50, query.limit))
      const body = await bridgeJson("GET", `/chats?limit=${fetchLimit}`, undefined, signal)
      const rawList = Array.isArray(body.chats) ? body.chats : []
      const decoded: SignalChat[] = []
      const seen = new Set<string>()
      for (const item of rawList) {
        const chat = decodeBridgeChat(item, state)
        if (chat !== undefined && !seen.has(chat.chat)) {
          seen.add(chat.chat)
          decoded.push(chat)
        }
      }
      const localOnly: SignalChat[] = []
      for (const wireId of state.localChatIds) {
        const localChat = state.chats.get(wireId)
        if (localChat !== undefined && !seen.has(wireId)) localOnly.push(localChat)
      }
      return filterChatsPage([...[...localOnly].reverse(), ...decoded], query)
    },
    async chat(chat, signal) {
      const wire = normalizeWireChatId(chat)
      const cached = state.chats.get(wire)
      if (cached !== undefined) return cached
      const body = await bridgeJson("GET", "/chats?limit=200", undefined, signal).catch(() => undefined)
      if (body !== undefined && Array.isArray(body.chats)) {
        for (const item of body.chats) decodeBridgeChat(item, state)
      }
      return state.chats.get(wire)
    },
    createChat(recipient, title) {
      const trimmed = recipient.trim()
      const wireId = normalizeWireChatId(trimmed)
      const bridgeId = toBridgeChatId(wireId, state.bridgeChatIds)
      state.bridgeChatIds.set(wireId, bridgeId)
      const existing = state.chats.get(wireId)
      if (existing !== undefined) return Promise.resolve(existing)
      const kind: ChatKind = wireId === "note:self" ? "NoteToSelf" : wireId.startsWith("group:") ? "GroupV2" : "DirectChat"
      const created: SignalChat = {
        chat: wireId,
        title: title?.trim() || trimmed,
        kind,
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        blocked: false,
        requestState: "Accepted",
        safetyState: kind === "NoteToSelf" ? "Verified" : "Unverified",
        disappearingSeconds: 0,
        isMember: true,
        isAdmin: kind === "GroupV2",
        adminOnly: false,
      }
      state.chats.set(wireId, created)
      state.localChatIds.add(wireId)
      emit({ kind: "changed", chat: wireId })
      return Promise.resolve(created)
    },
    pinChat(chat, pinned) {
      emit({ kind: "changed", chat: applyLoopbackOverlay(state, chat, { pinned }) })
      return Promise.resolve()
    },
    muteChat(chat, muted) {
      emit({ kind: "changed", chat: applyLoopbackOverlay(state, chat, { muted }) })
      return Promise.resolve()
    },
    archiveChat(chat, archived) {
      emit({ kind: "changed", chat: applyLoopbackOverlay(state, chat, { archived }) })
      return Promise.resolve()
    },
    respondRequest(chat, decision) {
      const wire = normalizeWireChatId(chat)
      if (decision === "accept") applyLoopbackOverlay(state, wire, { requestState: "Accepted", blocked: false })
      else if (decision === "block") applyLoopbackOverlay(state, wire, { requestState: "Blocked", blocked: true })
      else {
        state.chats.delete(wire)
        state.localChatIds.delete(wire)
        state.messages.delete(wire)
      }
      emit({ kind: "changed", chat: wire })
      return Promise.resolve()
    },
    setDisappearing(chat, seconds) {
      emit({ kind: "changed", chat: applyLoopbackOverlay(state, chat, { disappearingSeconds: seconds }) })
      return Promise.resolve()
    },
    createGroup: () => loopbackUnsupported("Creating Signal groups"),
    updateGroup: () => loopbackUnsupported("Updating Signal groups"),
    addGroupMembers: () => loopbackUnsupported("Adding Signal group members"),
    removeGroupMember: () => loopbackUnsupported("Removing Signal group members"),
    leaveGroup: () => loopbackUnsupported("Leaving Signal groups"),
    safetyNumber(chat) {
      const wire = normalizeWireChatId(chat)
      const existing = state.safetyNumbers.get(wire)
      if (existing !== undefined) return Promise.resolve(existing)
      const computed = computeSafetyNumber60(state.profile?.aci ?? "aci:self", wire)
      const entry: SignalSafetyNumber = {
        chat: wire,
        digits60: computed.digits60,
        fingerprint: computed.fingerprint,
        state: state.chats.get(wire)?.safetyState ?? "Unverified",
      }
      state.safetyNumbers.set(wire, entry)
      return Promise.resolve(entry)
    },
    verifySafetyNumber(chat) {
      const wire = normalizeWireChatId(chat)
      const computed = computeSafetyNumber60(state.profile?.aci ?? "aci:self", wire)
      const verified: SignalSafetyNumber = {
        chat: wire,
        digits60: computed.digits60,
        fingerprint: computed.fingerprint,
        state: "Verified",
        verifiedAt: Date.now(),
      }
      state.safetyNumbers.set(wire, verified)
      applyLoopbackOverlay(state, wire, { safetyState: "Verified" })
      emit({ kind: "safety", chat: wire, state: "Verified" })
      return Promise.resolve(verified)
    },
  }
}

function loopbackMessageAndMediaMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "history" | "search" | "send" | "reply" | "react" | "edit" | "remove"
  | "markRead" | "sendTyping" | "uploadAttachment" | "getAttachment" | "catchUp" | "listen"
> {
  const { state, timeoutMs, bridgeJson, emit } = ctx
  const mediaTimeout = Math.max(timeoutMs, MEDIA_TIMEOUT_MS)

  return {
    async history(chat, cursor, limit, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const clamped = Math.min(200, Math.max(1, Math.trunc(limit)))
      const params = new URLSearchParams({ limit: String(clamped) })
      if (/^[1-9][0-9]{0,15}$/.test(cursor.trim())) params.set("before", cursor.trim())
      const body = await bridgeJson("GET", `/chats/${encodeURIComponent(bridgeChat)}/messages?${params.toString()}`, undefined, signal)
      const rawList = Array.isArray(body.messages) ? body.messages : []
      const decoded: SignalMessage[] = []
      for (const item of rawList) {
        const msg = decodeBridgeMessage(item, wire, state)
        if (msg !== undefined) decoded.push(msg)
      }
      decoded.sort((a, b) => b.timestamp - a.timestamp)
      const deleted = state.deletedMessageIds.get(wire)
      const merged = decoded.map((m) => (deleted?.has(m.id) === true ? { ...m, deletedForMe: true } : m))
      state.messages.set(wire, merged)
      const visible = merged.filter((m) => m.deletedForMe !== true)
      const oldestTs = visible.length >= clamped ? visible[visible.length - 1]?.timestamp : undefined
      return {
        messages: visible,
        cursor: oldestTs !== undefined && oldestTs > 0 ? String(oldestTs) : "",
        unread: state.chats.get(wire)?.unread ?? 0,
        readUpTo: visible[0]?.id ?? 0,
      }
    },
    async search(text, chat, _cursor, limit, signal) {
      const trimmed = text.trim()
      if (trimmed === "") return { messages: [], chats: [], cursor: "" }
      const clamped = Math.min(100, Math.max(1, Math.trunc(limit)))
      const filterWire = chat.trim() !== "" ? normalizeWireChatId(chat) : ""
      const fetchLimit = filterWire !== "" ? 100 : clamped
      const params = new URLSearchParams({ q: trimmed, limit: String(fetchLimit) })
      const body = await bridgeJson("GET", `/search?${params.toString()}`, undefined, signal)
      const rawList = Array.isArray(body.results) ? body.results : []
      const messages: SignalMessage[] = []
      const chatMap = new Map<string, SignalChat>()
      for (const item of rawList) {
        const rec = asRecord(item)
        const rawChat = readStr(rec, "chatId")?.trim()
        if (rawChat === undefined || rawChat === "") continue
        const wireChat = normalizeWireChatId(rawChat)
        state.bridgeChatIds.set(wireChat, rawChat)
        if (filterWire !== "" && wireChat !== filterWire) continue
        const msg = decodeBridgeMessage(rec, wireChat, state)
        if (msg === undefined) continue
        if (state.deletedMessageIds.get(wireChat)?.has(msg.id) === true) continue
        messages.push(msg)
        if (!chatMap.has(wireChat)) {
          const cached = state.chats.get(wireChat)
          chatMap.set(wireChat, cached ?? {
            chat: wireChat,
            title: readStr(rec, "chatTitle")?.trim() || wireChat,
            kind: wireChat.startsWith("group:") ? "GroupV2" : "DirectChat",
            unread: 0,
            pinned: false,
            muted: false,
            archived: false,
            blocked: false,
            requestState: "Accepted",
            safetyState: "Unverified",
            disappearingSeconds: 0,
            isMember: true,
            isAdmin: false,
            adminOnly: false,
            lastMessage: msg,
          })
        }
      }
      return { messages: messages.slice(0, clamped), chats: [...chatMap.values()], cursor: "" }
    },
    async send(chat, text, _key, attachmentIds, signal, observeReceipt) {
      const wire = normalizeWireChatId(chat)
      const current = state.chats.get(wire)
      if (current?.safetyState === "Changed") {
        throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", "Safety number changed; verify before sending.")
      }
      if (current?.requestState === "PendingRequest" || current?.requestState === "Blocked") {
        throw new SignalWireError(409, "REQUEST_NOT_ACCEPTED", "Accept message request before sending.")
      }
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      let body: Record<string, unknown>
      let consumedAttachments: StagedLoopbackAttachment[] = []
      if (attachmentIds.length > 0) {
        if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
          throw new SignalWireError(400, "INVALID_ARGUMENT", `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per Signal message.`)
        }
        if (new Set(attachmentIds).size !== attachmentIds.length) {
          throw new SignalWireError(400, "INVALID_ARGUMENT", "Duplicate attachment IDs are not allowed.")
        }
        const resolved: StagedLoopbackAttachment[] = []
        for (const attId of attachmentIds) {
          const staged = state.stagedAttachments.get(attId)
          if (staged === undefined) {
            throw new SignalWireError(404, "ATTACHMENT_NOT_FOUND", `Staged attachment ${attId} was not found.`)
          }
          resolved.push(staged)
        }
        body = await bridgeJson(
          "POST",
          "/send-media",
          {
            chatId: bridgeChat,
            text,
            attachments: resolved.map((att) => ({
              contentType: att.mime,
              ...(att.fileName === undefined ? {} : { fileName: att.fileName }),
              dataBase64: att.base64,
            })),
          },
          signal,
          mediaTimeout,
        )
        consumedAttachments = resolved
      } else {
        body = await bridgeJson("POST", "/send", { chatId: bridgeChat, text }, signal)
      }
      const msg = decodeBridgeMessage(body.message, wire, state)
      if (readBool(body, "sent") !== true || msg === undefined) {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge send response is incomplete.")
      }
      for (const att of consumedAttachments) state.stagedAttachments.delete(att.id)
      observeReceipt?.(msg.id)
      state.messages.set(wire, [msg, ...(state.messages.get(wire) ?? [])])
      if (current !== undefined) state.chats.set(wire, { ...current, lastMessage: msg })
      emit({ kind: "changed", chat: wire })
      return msg
    },
    reply: () => loopbackUnsupported("Quoted message replies"),
    react: () => loopbackUnsupported("Message reactions"),
    edit: () => loopbackUnsupported("Message editing"),
    remove(chat, message, forEveryone) {
      if (forEveryone) return loopbackUnsupported("Delete for everyone")
      const wire = normalizeWireChatId(chat)
      const rows = state.messages.get(wire) ?? []
      const deleted = state.deletedMessageIds.get(wire) ?? new Set<number>()
      deleted.add(message)
      state.deletedMessageIds.set(wire, deleted)
      state.messages.set(wire, rows.map((m) => (m.id === message ? { ...m, deletedForMe: true } : m)))
      emit({ kind: "changed", chat: wire })
      return Promise.resolve()
    },
    async markRead(chat, upTo, signal) {
      const wire = normalizeWireChatId(chat)
      const prev = state.chatOverlays.get(wire) ?? {}
      const current = state.chats.get(wire) ?? (await fetchUnlistedChat(state, bridgeJson, wire, signal))
      const read = current?.unread ?? 0
      state.chatOverlays.set(wire, { ...prev, unreadBaseline: (prev.unreadBaseline ?? 0) + read })
      if (current !== undefined) state.chats.set(wire, { ...current, unread: 0 })
      emit({ kind: "read", chat: wire })
      return { unread: 0, readUpTo: upTo }
    },
    sendTyping: () => Promise.resolve(),
    uploadAttachment(mime, base64, fileName) {
      const now = Date.now()
      pruneStagedAttachments(state, now)
      const id = `att_${randomBytes(16).toString("hex")}`
      const cleanMime = normalizeAttachmentMime(mime)
      const staged: StagedLoopbackAttachment = {
        id,
        mime: cleanMime,
        base64,
        ...(fileName === undefined || fileName.trim() === "" ? {} : { fileName: fileName.trim() }),
        stagedAt: now,
      }
      state.stagedAttachments.set(id, staged)
      return Promise.resolve({
        id,
        mime: cleanMime,
        base64,
        ...(staged.fileName === undefined ? {} : { fileName: staged.fileName }),
      })
    },
    async getAttachment(id, signal) {
      const staged = state.stagedAttachments.get(id)
      if (staged !== undefined) {
        return {
          id: staged.id,
          mime: staged.mime,
          base64: staged.base64,
          ...(staged.fileName === undefined ? {} : { fileName: staged.fileName }),
        }
      }
      const body = await bridgeJson("GET", `/attachments/${encodeURIComponent(id)}`, undefined, signal, mediaTimeout)
      const dataBase64 = readStr(body, "dataBase64")
      if (dataBase64 === undefined) {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge attachment response is incomplete.")
      }
      const attRec = asRecord(body.attachment)
      const mime = normalizeAttachmentMime(readStr(attRec, "contentType") ?? readStr(attRec, "mime"))
      const fileName = readStr(attRec, "fileName")?.trim()
      return {
        id: readStr(attRec, "id")?.trim() || id,
        mime,
        base64: dataBase64,
        ...(fileName !== undefined && fileName !== "" ? { fileName } : {}),
      }
    },
    catchUp() { return Promise.resolve({ point: state.point }) },
    listen(receive) {
      state.listeners.add(receive)
      return Promise.resolve(() => { state.listeners.delete(receive) })
    },
  }
}

export function createAndroidLoopbackSignalApi(baseUrl: string, bearerToken: string, timeoutMs = DEFAULT_TIMEOUT_MS): SignalUserApi {
  const bridgeJson = makeLoopbackBridgeRequester(baseUrl, bearerToken, timeoutMs)
  const state: LoopbackState = {
    lastDeviceName: "Alpha Phone",
    autoAdoptSuppressed: false,
    bridgeDisconnected: false,
    linkedDevices: [],
    chats: new Map(),
    localChatIds: new Set(),
    bridgeChatIds: new Map(),
    chatOverlays: new Map(),
    messages: new Map(),
    deletedMessageIds: new Map(),
    stagedAttachments: new Map(),
    safetyNumbers: new Map(),
    bridgeMsgIdToNum: new Map(),
    numToBridgeMsgId: new Map(),
    point: 1,
    listeners: new Set(),
  }
  const emit = (update: SignalAccountUpdate) => {
    for (const listener of state.listeners) listener(update)
  }
  const ctx: LoopbackCtx = { state, timeoutMs, bridgeJson, emit }
  return { ...loopbackAccountMethods(ctx), ...loopbackChatMethods(ctx), ...loopbackMessageAndMediaMethods(ctx) }
}
