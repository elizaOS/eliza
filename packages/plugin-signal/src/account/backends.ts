// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"; spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import { randomBytes, randomInt, randomUUID } from "node:crypto"
import { Option, Schema } from "effect"
import {
  SignalChatWire,
  SignalMessageWire,
  SignalSafetyNumberWire,
  signalMaxAttachmentBytes,
  type SignalAccountProfile,
  type SignalAttachment,
  type SignalAttachmentData,
  type SignalChat,
  type SignalDevice,
  type SignalGroupInviteLink,
  type SignalMessage,
  type SignalPrivacySettings,
  type SignalSafetyNumber,
} from "@elizaos/plugin-signal-client"
import type { SignalAccountUpdate, SignalAuthResult, SignalUserApi } from "./api.vibe"
import {
  CACHED_ATTACHMENT_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_CACHED_ATTACHMENTS,
  MAX_CACHED_MESSAGES_PER_CHAT,
  MAX_RESPONSE_BYTES,
  asDisappearingTimer,
  asRecord,
  defaultPrivacySettings,
  delayWithAbort,
  filterChatsPage,
  loadPersistedState,
  mergePrivacySettings,
  normalizeAttachmentMime,
  normalizeWireChatId,
  paginateSlice,
  parseSignalServiceUrl,
  readBool,
  readNum,
  readStr,
  savePersistedState,
  troubleFromCause,
  wipePersistedState,
  type SignalBackendStorage,
} from "./backend-shared.ts"
import {
  SignalWireError,
  computeSafetyNumber60,
  decodeProvisionEnvelope,
  decodeProvisionMessage,
  decodeSignalContent,
  decodeSignalEnvelope,
  decodeValidatedBase64,
  generateEphemeralX25519,
  normalizeE164Phone,
  parseSignalLinkUri,
} from "./wire.ts"

export { createAndroidLoopbackSignalApi } from "./backend-loopback.ts"
export type { SignalBackendStorage, SignalStoreCipher } from "./backend-shared.ts"

const WS_INITIAL_BACKOFF_MS = 1_000
const WS_MAX_BACKOFF_MS = 30_000
const MAX_PERSISTED_MESSAGES_PER_CHAT = 200

interface StoredAttachmentEntry {
  readonly data: SignalAttachmentData
  readonly size: number
  readonly cachedAt: number
}

const decodeStoredChat = Schema.decodeUnknownOption(SignalChatWire)
const decodeStoredMessage = Schema.decodeUnknownOption(SignalMessageWire)
const decodeStoredSafety = Schema.decodeUnknownOption(SignalSafetyNumberWire)

function pruneCachedAttachments(cache: Map<string, StoredAttachmentEntry>, now: number): void {
  for (const [id, entry] of cache.entries()) {
    if (now - entry.cachedAt > CACHED_ATTACHMENT_TTL_MS) cache.delete(id)
  }
  while (cache.size >= MAX_CACHED_ATTACHMENTS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function storeCachedAttachment(cache: Map<string, StoredAttachmentEntry>, id: string, data: SignalAttachmentData, size: number): void {
  const now = Date.now()
  cache.delete(id)
  pruneCachedAttachments(cache, now)
  cache.set(id, { data, size, cachedAt: now })
}

function serializeWireAttachments(attachments: readonly SignalAttachment[]): readonly Record<string, unknown>[] {
  return attachments.map((a) => ({
    id: a.id,
    mime: a.mime,
    contentType: a.mime,
    size: a.size,
    ...(a.fileName === undefined ? {} : { fileName: a.fileName }),
    ...(a.voiceNote === true ? { voiceNote: true } : {}),
    ...(a.caption === undefined ? {} : { caption: a.caption }),
  }))
}

function requireComposableHttpChat(state: HttpServiceState, chat: string, verb: string): SignalChat | undefined {
  const current = state.chats.get(chat)
  if (current?.safetyState === "Changed") {
    throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", `Safety number changed. Verify before ${verb}.`)
  }
  if (current?.requestState === "PendingRequest" || current?.requestState === "Blocked") {
    throw new SignalWireError(409, "REQUEST_NOT_ACCEPTED", `Accept the message request before ${verb}.`)
  }
  return current
}

interface HttpServiceState {
  profile?: SignalAccountProfile
  privacy: SignalPrivacySettings
  password?: string
  identityPublicKey?: string
  sessionId?: string
  phone?: string
  transferId?: string
  provisioningUuid?: string
  provisioningCode?: string
  provisioningReady: boolean
  provisionedAci?: string
  provisionedPni?: string
  provisionedPhone?: string
  provisionedPassword?: string
  provisioningWs?: WebSocket
  wsAbort?: AbortController
  activeWs?: WebSocket
  linkedDevices: SignalDevice[]
  chats: Map<string, SignalChat>
  messages: Map<string, SignalMessage[]>
  attachments: Map<string, StoredAttachmentEntry>
  peerIdentityKeys: Map<string, string>
  safetyNumbers: Map<string, SignalSafetyNumber>
  nextMsgId: number
  point: number
  listeners: Set<(update: SignalAccountUpdate) => void>
}

interface HttpServiceCtx {
  readonly origin: string
  readonly timeoutMs: number
  readonly storage: SignalBackendStorage | undefined
  readonly state: HttpServiceState
  readonly request: (method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<{ readonly status: number; readonly data: Record<string, unknown>; readonly retryAfter: number }>
  readonly requestBinary: (path: string, signal?: AbortSignal) => Promise<{ readonly status: number; readonly contentType: string; readonly bytes: Buffer }>
  readonly emit: (update: SignalAccountUpdate) => void
  readonly appendMessage: (chat: string, message: SignalMessage) => SignalMessage
  readonly buildAuthResult: (profile: SignalAccountProfile) => SignalAuthResult
  readonly persist: () => Promise<void>
  readonly hydrate: () => Promise<void>
}

function wsUrlOf(origin: string, path: string): string {
  const parsed = new URL(origin)
  const proto = parsed.protocol === "https:" ? "wss:" : "ws:"
  return `${proto}//${parsed.host}${path}`
}

function errorFromStatus(status: number, data: Record<string, unknown>, fallbackCode: string, fallbackMessage: string): SignalWireError {
  if (status === 401) return new SignalWireError(401, "UNAUTHORIZED", "Signal session expired or was revoked.")
  const rawCode = readStr(data, "code")
  const code = rawCode !== undefined && rawCode !== "" ? rawCode.toUpperCase() : fallbackCode
  const message = readStr(data, "message") ?? readStr(data, "error") ?? fallbackMessage
  return new SignalWireError(status, code, message)
}

async function readBoundedBytes(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new SignalWireError(502, "RESPONSE_TOO_LARGE", "Signal response exceeded size limit.")
  }
  const reader = response.body?.getReader()
  if (reader === undefined) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > MAX_RESPONSE_BYTES) throw new SignalWireError(502, "RESPONSE_TOO_LARGE", "Signal response exceeded size limit.")
    return buf
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const step = await reader.read()
    if (step.done) break
    total += step.value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new SignalWireError(502, "RESPONSE_TOO_LARGE", "Signal response exceeded size limit.")
    }
    chunks.push(step.value)
  }
  return Buffer.concat(chunks)
}

function buildAuthHeader(state: HttpServiceState): string | undefined {
  if (state.profile === undefined || state.password === undefined || state.password === "") return undefined
  const login = state.profile.deviceId > 1 ? `${state.profile.aci}.${state.profile.deviceId}` : state.profile.aci
  return `Basic ${Buffer.from(`${login}:${state.password}`, "utf8").toString("base64")}`
}

function makeHttpContext(origin: string, timeoutMs: number, storage: SignalBackendStorage | undefined): HttpServiceCtx {
  const state: HttpServiceState = {
    privacy: defaultPrivacySettings(),
    provisioningReady: false,
    linkedDevices: [],
    chats: new Map(),
    messages: new Map(),
    attachments: new Map(),
    peerIdentityKeys: new Map(),
    safetyNumbers: new Map(),
    nextMsgId: 1,
    point: 1,
    listeners: new Set(),
  }

  const fetchWithAuth = async (method: string, path: string, headers: Record<string, string>, rawBody: string | undefined, signal?: AbortSignal): Promise<Response> => {
    const auth = buildAuthHeader(state)
    if (auth !== undefined) headers.authorization = auth
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
    try {
      return await fetch(`${origin}${path}`, { method, headers, body: rawBody, signal: combined })
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  const request: HttpServiceCtx["request"] = async (method, path, body, signal) => {
    const headers: Record<string, string> = { accept: "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    const response = await fetchWithAuth(method, path, headers, body === undefined ? undefined : JSON.stringify(body), signal)
    const retryAfter = Number(response.headers.get("retry-after") ?? "0")
    const bytes = await readBoundedBytes(response)
    const text = bytes.toString("utf8")
    let data: Record<string, unknown> = {}
    if (text.trim() !== "") {
      try { data = asRecord(JSON.parse(text)) } catch { data = {} }
    }
    if (response.status === 401) {
      throw new SignalWireError(
        401,
        readStr(data, "code") ?? "UNAUTHORIZED",
        readStr(data, "message") ?? "Signal session expired or was revoked.",
      )
    }
    if (response.status === 429) {
      throw Object.assign(
        new SignalWireError(429, "FLOOD_WAIT", "Too many requests. Try again shortly."),
        { retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 30 },
      )
    }
    if (response.status === 409 && readStr(data, "code") === "mismatched_identity") {
      throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", "Safety number changed for this contact.")
    }
    return { status: response.status, data, retryAfter: Number.isFinite(retryAfter) ? retryAfter : 0 }
  }

  const requestBinary: HttpServiceCtx["requestBinary"] = async (path, signal) => {
    const response = await fetchWithAuth("GET", path, {}, undefined, signal)
    const bytes = await readBoundedBytes(response)
    if (response.status === 401) {
      throw new SignalWireError(401, "UNAUTHORIZED", "Signal session expired or was revoked.")
    }
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      bytes,
    }
  }

  const emit: HttpServiceCtx["emit"] = (update) => {
    if (update.kind !== "message") state.point += 1
    for (const listener of state.listeners) listener(update)
  }

  const appendMessage: HttpServiceCtx["appendMessage"] = (chat, message) => {
    const rows = [...(state.messages.get(chat) ?? [])]
    const insertAt = rows.findIndex((row) => row.timestamp < message.timestamp)
    if (insertAt === -1) rows.push(message)
    else rows.splice(insertAt, 0, message)
    const nextRows = rows.slice(0, MAX_CACHED_MESSAGES_PER_CHAT)
    state.messages.set(chat, nextRows)
    const current = state.chats.get(chat)
    if (current !== undefined && nextRows[0] !== undefined) state.chats.set(chat, { ...current, lastMessage: nextRows[0] })
    return message
  }

  const persist = async () => {
    const serializedMessages: Record<string, SignalMessage[]> = {}
    for (const [chatId, rows] of state.messages.entries()) {
      serializedMessages[chatId] = rows.slice(0, MAX_PERSISTED_MESSAGES_PER_CHAT)
    }
    await savePersistedState(storage, {
      chats: [...state.chats.values()],
      messages: serializedMessages,
      privacy: state.privacy,
      identityPublicKey: state.identityPublicKey ?? "",
      peerIdentityKeys: Object.fromEntries(state.peerIdentityKeys.entries()),
      safetyNumbers: Object.fromEntries(state.safetyNumbers.entries()),
      nextMsgId: state.nextMsgId,
    }).catch(() => undefined)
  }

  const hydrate = async () => {
    const loaded = await loadPersistedState(storage)
    if (loaded === undefined) return
    if (Array.isArray(loaded.chats)) {
      for (const item of loaded.chats) {
        const parsed = decodeStoredChat(item)
        if (Option.isSome(parsed)) state.chats.set(parsed.value.chat, parsed.value)
      }
    }
    const rawMsgs = asRecord(loaded.messages)
    for (const [chatId, list] of Object.entries(rawMsgs)) {
      if (Array.isArray(list)) {
        const decoded: SignalMessage[] = []
        for (const row of list) {
          const parsed = decodeStoredMessage(row)
          if (Option.isSome(parsed)) decoded.push(parsed.value)
          if (decoded.length >= MAX_CACHED_MESSAGES_PER_CHAT) break
        }
        state.messages.set(chatId, decoded)
      }
    }
    state.privacy = mergePrivacySettings(asRecord(loaded.privacy), state.privacy)
    const idKey = readStr(loaded, "identityPublicKey")
    if (idKey !== undefined && idKey !== "") state.identityPublicKey = idKey
    const peerKeys = asRecord(loaded.peerIdentityKeys)
    for (const [k, v] of Object.entries(peerKeys)) {
      if (typeof v === "string" && v !== "") state.peerIdentityKeys.set(k, v)
    }
    const safeties = asRecord(loaded.safetyNumbers)
    for (const [k, v] of Object.entries(safeties)) {
      const parsed = decodeStoredSafety(v)
      if (Option.isSome(parsed)) state.safetyNumbers.set(k, parsed.value)
    }
    const nextId = readNum(loaded, "nextMsgId")
    if (nextId !== undefined && nextId > state.nextMsgId) state.nextMsgId = Math.trunc(nextId)
  }

  const buildAuthResult: HttpServiceCtx["buildAuthResult"] = (profile) => {
    state.profile = profile
    if (state.identityPublicKey === undefined) {
      state.identityPublicKey = generateEphemeralX25519().publicKeyDerB64
    }
    if (!state.chats.has("note:self")) {
      state.chats.set("note:self", {
        chat: "note:self", title: "Note to Self", kind: "NoteToSelf", unread: 0, pinned: false, muted: false, archived: false, blocked: false,
        requestState: "Accepted", safetyState: "Verified", disappearingSeconds: 0, isMember: true, isAdmin: false, adminOnly: false,
      })
    }
    const primaryDevice: SignalDevice = { deviceId: profile.deviceId, name: profile.deviceName, isPrimary: profile.mode === "PrimaryDevice", createdAt: Date.now(), lastSeenAt: Date.now() }
    if (!state.linkedDevices.some((d) => d.deviceId === primaryDevice.deviceId)) state.linkedDevices = [primaryDevice, ...state.linkedDevices]
    return {
      profile,
      linkedDevices: [...state.linkedDevices],
      session: JSON.stringify({
        profile,
        password: state.password ?? "",
        identityPublicKey: state.identityPublicKey ?? "",
      }),
    }
  }

  return { origin, timeoutMs, storage, state, request, requestBinary, emit, appendMessage, buildAuthResult, persist, hydrate }
}

function closeProvisioningWs(state: HttpServiceState): void {
  if (state.provisioningWs !== undefined) {
    try { state.provisioningWs.close() } catch { state.provisioningWs = undefined }
    state.provisioningWs = undefined
  }
}

function stopHttpSockets(state: HttpServiceState): void {
  closeProvisioningWs(state)
  state.wsAbort?.abort()
  state.wsAbort = undefined
  if (state.activeWs !== undefined) {
    try { state.activeWs.close() } catch { state.activeWs = undefined }
    state.activeWs = undefined
  }
}

async function resetHttpLocalState(state: HttpServiceState, storage: SignalBackendStorage | undefined): Promise<void> {
  state.profile = undefined
  state.password = undefined
  state.identityPublicKey = undefined
  state.linkedDevices = []
  state.chats.clear()
  state.messages.clear()
  state.attachments.clear()
  state.peerIdentityKeys.clear()
  state.safetyNumbers.clear()
  await wipePersistedState(storage)
}

function applyDecodedProvisionBytes(state: HttpServiceState, bytes: Uint8Array): boolean {
  try {
    const env = decodeProvisionEnvelope(bytes)
    const msg = decodeProvisionMessage(env.body)
    state.provisioningCode = msg.provisioningCode
    state.provisionedAci = normalizeWireChatId(msg.aci)
    if (msg.pni !== undefined) state.provisionedPni = msg.pni
    if (msg.number !== undefined) state.provisionedPhone = msg.number
    state.provisioningReady = true
    return true
  } catch {
    return false
  }
}

function applyProvisioningPayload(state: HttpServiceState, raw: unknown): void {
  if (typeof raw === "string") {
    let parsed: Record<string, unknown>
    try { parsed = asRecord(JSON.parse(raw)) } catch { return }
    const uuid = readStr(parsed, "uuid")
    if (uuid !== undefined && uuid !== "") state.provisioningUuid = uuid
    const type = readStr(parsed, "type")
    const code = readStr(parsed, "provisioningCode") ?? readStr(asRecord(parsed.provision), "provisioningCode")
    if (type === "provisioning" || code !== undefined || readStr(parsed, "body") !== undefined) {
      const bodyB64 = readStr(parsed, "body")
      if (bodyB64 !== undefined && bodyB64 !== "" && applyDecodedProvisionBytes(state, Buffer.from(bodyB64, "base64"))) {
        return
      }
      if (code !== undefined && code !== "") state.provisioningCode = code
      const aci = readStr(parsed, "aci")
      if (aci !== undefined && aci !== "") state.provisionedAci = normalizeWireChatId(aci)
      const pwd = readStr(parsed, "password")
      if (pwd !== undefined && pwd !== "") state.provisionedPassword = pwd
      state.provisioningReady = true
    }
    return
  }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    applyDecodedProvisionBytes(state, bytes)
    return
  }
  if (typeof Blob !== "undefined" && raw instanceof Blob) {
    void raw.arrayBuffer().then((buf) => {
      applyDecodedProvisionBytes(state, new Uint8Array(buf))
    }).catch(() => undefined)
  }
}

function registrationAndLinkMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "registerStart" | "registerCaptcha" | "registerResend" | "registerVerify" | "registerIdentity" | "saveProfilePin"
  | "startLinkQr" | "pollProvisioning" | "finishLink" | "listDevices" | "sendProvisionEnvelope" | "unlinkDevice"
> {
  const { origin, state, request, emit, buildAuthResult, persist } = ctx

  return {
    async registerStart(phone, transport, signal) {
      const normalized = normalizeE164Phone(phone)
      if (normalized === undefined) throw new SignalWireError(400, "INVALID_PHONE", "Enter a valid phone number with country code.")
      state.phone = normalized
      const res = await request("POST", "/v1/verification/session", { number: normalized }, signal)
      const sessionId = readStr(res.data, "id") ?? randomUUID()
      state.sessionId = sessionId
      if (res.status === 402 || readStr(res.data, "code") === "captcha_required") return { sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "INVALID_PHONE", "Could not start phone verification.")
      const patch = await request("PATCH", `/v1/verification/session/${encodeURIComponent(sessionId)}`, { transport: transport === "Voice" ? "voice" : "sms" }, signal)
      if (patch.status === 402 || readStr(patch.data, "code") === "captcha_required") return { sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (patch.status >= 400) throw errorFromStatus(patch.status, patch.data, "UNREACHABLE", "Could not send verification code.")
      return { sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerCaptcha(token, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "Verification session expired. Start again.")
      const res = await request("PATCH", `/v1/verification/session/${encodeURIComponent(state.sessionId)}`, { captcha: token, transport: "sms" }, signal)
      if (res.status === 402 || readStr(res.data, "code") === "captcha_required") return { sessionId: state.sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "CAPTCHA_REQUIRED", "CAPTCHA verification failed.")
      return { sessionId: state.sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerResend(transport, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "Verification session expired. Start again.")
      const res = await request("PATCH", `/v1/verification/session/${encodeURIComponent(state.sessionId)}`, { transport: transport === "Voice" ? "voice" : "sms" }, signal)
      if (res.status === 402 || readStr(res.data, "code") === "captcha_required") return { sessionId: state.sessionId, needsCaptcha: true, resendAfterSeconds: 30 }
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not resend verification code.")
      return { sessionId: state.sessionId, needsCaptcha: false, resendAfterSeconds: 30 }
    },
    async registerVerify(code, signal) {
      if (state.sessionId === undefined) throw new SignalWireError(409, "EXPIRED_CODE", "Verification session expired. Start again.")
      const res = await request("PUT", `/v1/verification/session/${encodeURIComponent(state.sessionId)}/code`, { code }, signal)
      if (res.status === 410) throw new SignalWireError(410, "EXPIRED_CODE", "That verification code expired.")
      if (res.status === 403) throw new SignalWireError(403, "WRONG_CODE", "That verification code did not match.")
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "WRONG_CODE", "Could not verify code.")
    },
    async registerIdentity(signal) {
      const password = randomBytes(24).toString("base64url")
      state.password = password
      const keys = generateEphemeralX25519()
      state.identityPublicKey = keys.publicKeyDerB64
      const res = await request("POST", "/v1/registration", { sessionId: state.sessionId, password, aciIdentityKey: keys.publicKeyDerB64, pniIdentityKey: generateEphemeralX25519().publicKeyDerB64, registrationId: 1001 }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not register account.")
      const rawAci = readStr(res.data, "uuid") ?? readStr(res.data, "aci")
      if (rawAci === undefined || rawAci === "") throw new SignalWireError(502, "UNREACHABLE", "Registration response did not include an account ID.")
      const aci = normalizeWireChatId(rawAci)
      const pni = readStr(res.data, "pni")
      state.profile = { aci, ...(pni === undefined ? {} : { pni }), ...(state.phone === undefined ? {} : { phone: state.phone }), displayName: "", deviceId: 1, deviceName: "Alpha Phone", mode: "PrimaryDevice", regLock: false }
      const keysRes = await request("PUT", "/v2/keys", { identityKey: keys.publicKeyDerB64, signedPreKey: { keyId: 1, publicKey: keys.publicKeyDerB64, signature: "sig" }, preKeys: [] }, signal)
      if (keysRes.status >= 400) throw errorFromStatus(keysRes.status, keysRes.data, "UNREACHABLE", "Could not publish account keys.")
    },
    async saveProfilePin(displayName, pin, regLock, signal) {
      const base = state.profile
      if (base === undefined) throw new SignalWireError(409, "SESSION_REVOKED", "Register your phone number before saving a profile.")
      const profRes = await request("PUT", "/v1/profile", { displayName }, signal)
      if (profRes.status >= 400) throw errorFromStatus(profRes.status, profRes.data, "PROFILE_UPDATE_FAILED", "Could not save profile.")
      if (pin !== "") {
        const pinRes = await request("PUT", "/v2/pin", { pin, registrationLock: regLock }, signal)
        if (pinRes.status >= 400) throw errorFromStatus(pinRes.status, pinRes.data, "PIN_UPDATE_FAILED", "Could not save Signal PIN.")
      }
      const result = buildAuthResult({ ...base, displayName, regLock })
      await persist()
      return result
    },
    async startLinkQr(_deviceName, signal) {
      closeProvisioningWs(state)
      const keys = generateEphemeralX25519()
      state.identityPublicKey = keys.publicKeyDerB64
      state.provisioningUuid = undefined
      state.provisioningCode = undefined
      state.provisioningReady = false
      state.provisionedAci = undefined
      state.provisionedPni = undefined
      state.provisionedPhone = undefined
      state.provisionedPassword = undefined
      const fallbackUuid = randomUUID()
      const wsEndpoint = wsUrlOf(origin, "/v1/websocket/provisioning/")
      try {
        const ws = new WebSocket(wsEndpoint)
        ws.binaryType = "arraybuffer"
        state.provisioningWs = ws
        ws.addEventListener("message", (event) => {
          applyProvisioningPayload(state, event.data)
        })
        ws.addEventListener("close", () => {
          if (state.provisioningWs === ws) state.provisioningWs = undefined
        })
        await new Promise<void>((resolve) => {
          const timer = AbortSignal.timeout(400)
          const onUuidMessage = () => {
            if (state.provisioningUuid !== undefined) done()
          }
          const done = () => {
            ws.removeEventListener("message", onUuidMessage)
            ws.removeEventListener("error", done)
            ws.removeEventListener("close", done)
            timer.removeEventListener("abort", done)
            signal.removeEventListener("abort", done)
            resolve()
          }
          ws.addEventListener("message", onUuidMessage)
          ws.addEventListener("error", done, { once: true })
          ws.addEventListener("close", done, { once: true })
          timer.addEventListener("abort", done, { once: true })
          signal.addEventListener("abort", done, { once: true })
        })
      } catch {
        state.provisioningWs = undefined
      }
      const uuid = state.provisioningUuid ?? fallbackUuid
      state.provisioningUuid = uuid
      return {
        provisioningUuid: uuid,
        provisioningUri: `sgnl://linkdevice?uuid=${encodeURIComponent(uuid)}&pub_key=${encodeURIComponent(keys.publicKeyDerB64)}`,
        expiresAt: Date.now() + 300_000,
      }
    },
    async pollProvisioning(signal) {
      if (state.provisioningReady) return true
      if (state.provisioningUuid === undefined) return false
      try {
        const res = await request("GET", `/v1/provisioning/${encodeURIComponent(state.provisioningUuid)}`, undefined, signal)
        if (res.status === 200) {
          applyProvisioningPayload(state, JSON.stringify(res.data))
          return state.provisioningReady
        }
      } catch {
        return state.provisioningReady
      }
      return state.provisioningReady
    },
    async finishLink(deviceName, signal) {
      if (state.provisioningUuid !== undefined && !state.provisioningReady) {
        throw new SignalWireError(409, "LINK_PENDING", "Waiting for your primary phone to scan the QR code.")
      }
      const code = state.provisioningCode ?? "provision"
      const nextPassword = state.provisionedPassword ?? randomBytes(24).toString("base64url")
      state.password = nextPassword
      const res = await request("PUT", `/v1/devices/${encodeURIComponent(code)}`, { name: deviceName, password: nextPassword }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "INVALID_LINK_URI", "Could not finish linking this device.")
      const rawAci = readStr(res.data, "aci") ?? readStr(res.data, "uuid") ?? state.provisionedAci
      if (rawAci === undefined || rawAci === "") throw new SignalWireError(502, "UNREACHABLE", "Link response did not include an account ID.")
      const deviceId = Math.max(2, Math.trunc(readNum(res.data, "deviceId") ?? 2))
      closeProvisioningWs(state)
      const result = buildAuthResult({
        aci: normalizeWireChatId(rawAci),
        ...(state.provisionedPni === undefined ? {} : { pni: state.provisionedPni }),
        ...(state.provisionedPhone === undefined ? {} : { phone: state.provisionedPhone }),
        displayName: readStr(res.data, "displayName") ?? deviceName,
        deviceId,
        deviceName,
        mode: "LinkedDevice",
        regLock: false,
      })
      await persist()
      return result
    },
    async listDevices(signal) {
      const res = await request("GET", "/v1/devices", undefined, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not load linked devices.")
      if (Array.isArray(res.data.devices)) {
        const parsed: SignalDevice[] = []
        for (const item of res.data.devices) {
          const rec = asRecord(item)
          const id = readNum(rec, "id") ?? readNum(rec, "deviceId")
          if (id !== undefined && id > 0) {
            parsed.push({
              deviceId: Math.trunc(id),
              name: readStr(rec, "name") ?? `Device ${Math.trunc(id)}`,
              isPrimary: Math.trunc(id) === 1,
              createdAt: readNum(rec, "created") ?? readNum(rec, "createdAt") ?? Date.now(),
              lastSeenAt: readNum(rec, "lastSeen") ?? readNum(rec, "lastSeenAt") ?? Date.now(),
            })
          }
        }
        if (parsed.length > 0) state.linkedDevices = parsed
      }
      return [...state.linkedDevices]
    },
    async sendProvisionEnvelope(uri, signal) {
      const parsed = parseSignalLinkUri(uri)
      if (parsed === undefined) throw new SignalWireError(400, "INVALID_LINK_URI", "That device link is not valid.")
      const res = await request("PUT", `/v1/provisioning/${encodeURIComponent(parsed.uuid)}`, { body: Buffer.from(parsed.pubKey, "utf8").toString("base64") }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "INVALID_LINK_URI", "Could not link companion device.")
      const nextId = state.linkedDevices.reduce((max, d) => Math.max(max, d.deviceId), 1) + 1
      state.linkedDevices = [...state.linkedDevices, { deviceId: nextId, name: `Device ${nextId}`, isPrimary: false, createdAt: Date.now(), lastSeenAt: Date.now() }]
      emit({ kind: "devices" })
      return [...state.linkedDevices]
    },
    async unlinkDevice(deviceId, signal) {
      if (deviceId <= 1) throw new SignalWireError(403, "CANNOT_UNLINK_PRIMARY", "Primary device cannot be unlinked.")
      const res = await request("DELETE", `/v1/devices/${deviceId}`, undefined, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not unlink device.")
      state.linkedDevices = state.linkedDevices.filter((d) => d.deviceId !== deviceId)
      emit({ kind: "devices" })
      return [...state.linkedDevices]
    },
  }
}

function migrationAndAccountSettingsMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "submitSvr2Pin" | "startTransferSession" | "applyTransfer" | "abortTransfer" | "importBackup"
  | "cancelOnboarding" | "restore" | "updateProfile" | "privacy" | "updatePrivacy" | "updatePin"
  | "signOut" | "forget" | "close" | "trouble"
> {
  const { storage, state, request, buildAuthResult, persist, hydrate } = ctx

  function completeRecoveredPassword(data: Record<string, unknown>): void {
    const pwd = readStr(data, "password") ?? readStr(data, "recoveryPassword") ?? readStr(asRecord(data.account), "password")
    if (pwd !== undefined && pwd !== "") state.password = pwd
    else if (state.password === undefined || state.password === "") state.password = randomBytes(24).toString("base64url")
  }

  async function finishMigratedPrimary(rawAci: string, displayName: string, phone: string | undefined, regLock = false): Promise<SignalAuthResult> {
    const result = buildAuthResult({
      aci: normalizeWireChatId(rawAci),
      ...(phone === undefined ? {} : { phone }),
      displayName,
      deviceId: 1,
      deviceName: "Alpha Phone",
      mode: "PrimaryDevice",
      regLock,
    })
    await persist()
    return result
  }

  return {
    async submitSvr2Pin(pin, phone, signal) {
      const targetPhone = phone !== undefined && phone.trim() !== "" ? normalizeE164Phone(phone) : state.phone
      if (targetPhone === undefined) {
        throw new SignalWireError(400, "INVALID_PHONE", "Enter your phone number to restore with your Signal PIN.")
      }
      state.phone = targetPhone
      const res = await request("POST", "/v1/svr2/restore", { number: targetPhone, pin }, signal)
      if (res.status === 423) throw new SignalWireError(423, "PIN_LOCKED", "Too many wrong PIN attempts. Recovery is locked.")
      if (res.status === 403) throw new SignalWireError(403, "PIN_MISMATCH", "That Signal PIN did not match.")
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not restore account.")
      completeRecoveredPassword(res.data)
      const rawAci = readStr(res.data, "aci") ?? readStr(res.data, "uuid")
      if (rawAci === undefined || rawAci === "") throw new SignalWireError(502, "UNREACHABLE", "Restore response did not include an account ID.")
      const profileData = asRecord(res.data.profile)
      const displayName = readStr(profileData, "displayName") ?? readStr(profileData, "name") ?? readStr(res.data, "displayName") ?? ""
      return finishMigratedPrimary(rawAci, displayName, targetPhone, true)
    },
    async startTransferSession(signal) {
      const res = await request("POST", "/v1/transfer/session", {}, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not start device transfer.")
      const transferId = readStr(res.data, "transferId") ?? readStr(res.data, "id") ?? randomUUID()
      state.transferId = transferId
      const sasCode = readStr(res.data, "sas") ?? readStr(res.data, "sasCode") ?? String(randomInt(100_000, 1_000_000))
      return { transferId, sasCode, qrUri: `sgnl://transfer?id=${encodeURIComponent(transferId)}` }
    },
    async applyTransfer(signal) {
      if (state.transferId === undefined) throw new SignalWireError(409, "TRANSFER_SAS_MISMATCH", "No active transfer session.")
      const confirmed = await request("POST", `/v1/transfer/${encodeURIComponent(state.transferId)}/confirm`, { matched: true }, signal)
      if (confirmed.status >= 400) throw errorFromStatus(confirmed.status, confirmed.data, "TRANSFER_SAS_MISMATCH", "Transfer code did not match.")
      const payload = await request("GET", `/v1/transfer/${encodeURIComponent(state.transferId)}/payload`, undefined, signal)
      if (payload.status >= 400) throw errorFromStatus(payload.status, payload.data, "UNREACHABLE", "Could not load transfer data.")
      completeRecoveredPassword(payload.data)
      const rawAci = readStr(payload.data, "aci") ?? readStr(payload.data, "sourceAci")
      if (rawAci === undefined || rawAci === "") throw new SignalWireError(502, "UNREACHABLE", "Transfer data did not include an account ID.")
      const profileData = asRecord(payload.data.profile)
      const displayName = readStr(profileData, "displayName") ?? readStr(profileData, "name") ?? readStr(payload.data, "displayName") ?? ""
      const phone = readStr(profileData, "phone") ?? readStr(payload.data, "phone")
      return finishMigratedPrimary(rawAci, displayName, phone)
    },
    abortTransfer() { state.transferId = undefined; return Promise.resolve() },
    async importBackup(passphrase, payload, mac, signal) {
      if (mac.trim() === "") {
        throw new SignalWireError(400, "BACKUP_CORRUPT", "Backup file is missing its authentication code.")
      }
      const res = await request("POST", "/v1/backup/verify", { passphrase, payload, mac }, signal)
      if (res.status >= 400) throw new SignalWireError(res.status === 400 ? 400 : 403, "BACKUP_CORRUPT", "Backup could not be verified.")
      const restored = asRecord(res.data.restored)
      completeRecoveredPassword(Object.keys(restored).length > 0 ? restored : res.data)
      const rawAci = readStr(res.data, "aci") ?? readStr(restored, "aci")
      if (rawAci === undefined || rawAci === "") throw new SignalWireError(502, "BACKUP_CORRUPT", "Backup did not include an account ID.")
      const restoredProfile = asRecord(restored.profile)
      const displayName = readStr(restoredProfile, "name") ?? readStr(restoredProfile, "displayName") ?? readStr(res.data, "displayName") ?? ""
      const phone = readStr(restoredProfile, "phone") ?? readStr(restored, "phone") ?? readStr(res.data, "phone")
      return finishMigratedPrimary(rawAci, displayName, phone)
    },
    cancelOnboarding() {
      closeProvisioningWs(state)
      state.sessionId = undefined
      state.transferId = undefined
      state.provisioningUuid = undefined
      state.provisioningCode = undefined
      state.provisioningReady = false
      return Promise.resolve()
    },
    async restore(session) {
      let parsed: Record<string, unknown>
      try {
        parsed = asRecord(JSON.parse(session))
      } catch {
        throw new SignalWireError(401, "SESSION_REVOKED", "Stored Signal session is unreadable.")
      }
      const rawProfile = asRecord(parsed.profile)
      const aci = readStr(rawProfile, "aci")
      const mode = readStr(rawProfile, "mode")
      const deviceId = readNum(rawProfile, "deviceId")
      if (aci === undefined || (mode !== "PrimaryDevice" && mode !== "LinkedDevice") || deviceId === undefined) {
        throw new SignalWireError(401, "SESSION_REVOKED", "Stored Signal session is incomplete.")
      }
      state.password = readStr(parsed, "password") ?? ""
      const storedIdKey = readStr(parsed, "identityPublicKey")
      if (storedIdKey !== undefined && storedIdKey !== "") state.identityPublicKey = storedIdKey
      await hydrate()
      return buildAuthResult({
        aci: normalizeWireChatId(aci),
        ...(readStr(rawProfile, "pni") === undefined ? {} : { pni: readStr(rawProfile, "pni") }),
        ...(readStr(rawProfile, "phone") === undefined ? {} : { phone: readStr(rawProfile, "phone") }),
        displayName: readStr(rawProfile, "displayName") ?? "",
        ...(readStr(rawProfile, "about") === undefined ? {} : { about: readStr(rawProfile, "about") }),
        ...(readStr(rawProfile, "aboutEmoji") === undefined ? {} : { aboutEmoji: readStr(rawProfile, "aboutEmoji") }),
        ...(readStr(rawProfile, "avatar") === undefined ? {} : { avatar: readStr(rawProfile, "avatar") }),
        ...(readStr(rawProfile, "username") === undefined ? {} : { username: readStr(rawProfile, "username") }),
        deviceId: Math.trunc(deviceId),
        deviceName: readStr(rawProfile, "deviceName") ?? "Alpha Phone",
        mode,
        regLock: readBool(rawProfile, "regLock") === true,
      })
    },
    async updateProfile(update, signal) {
      const current = state.profile
      if (current === undefined) throw new SignalWireError(401, "UNAUTHORIZED", "Sign in before editing your profile.")
      const res = await request("PATCH", "/v1/profile", { ...update }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "PROFILE_UPDATE_FAILED", "Could not update profile.")
      const next: SignalAccountProfile = {
        ...current,
        displayName: readStr(res.data, "displayName") ?? update.displayName ?? current.displayName,
        ...(readStr(res.data, "about") !== undefined ? { about: readStr(res.data, "about") } : update.about !== undefined ? { about: update.about } : current.about !== undefined ? { about: current.about } : {}),
        ...(readStr(res.data, "aboutEmoji") !== undefined ? { aboutEmoji: readStr(res.data, "aboutEmoji") } : update.aboutEmoji !== undefined ? { aboutEmoji: update.aboutEmoji } : current.aboutEmoji !== undefined ? { aboutEmoji: current.aboutEmoji } : {}),
        ...(readStr(res.data, "avatar") !== undefined ? { avatar: readStr(res.data, "avatar") } : update.avatar !== undefined ? { avatar: update.avatar } : current.avatar !== undefined ? { avatar: current.avatar } : {}),
        ...(readStr(res.data, "username") !== undefined ? { username: readStr(res.data, "username") } : update.username !== undefined ? { username: update.username } : current.username !== undefined ? { username: current.username } : {}),
      }
      state.profile = next
      await persist()
      return next
    },
    async privacy(signal) {
      const res = await request("GET", "/v1/privacy", undefined, signal)
      if (res.status >= 400 && res.status !== 404) throw errorFromStatus(res.status, res.data, "UNREACHABLE", "Could not load privacy settings.")
      if (res.status === 200) {
        const share = readStr(res.data, "phoneNumberSharing")
        state.privacy = {
          readReceipts: readBool(res.data, "readReceipts") ?? state.privacy.readReceipts,
          typingIndicators: readBool(res.data, "typingIndicators") ?? state.privacy.typingIndicators,
          linkPreviews: readBool(res.data, "linkPreviews") ?? state.privacy.linkPreviews,
          sealedSender: readBool(res.data, "sealedSender") ?? state.privacy.sealedSender,
          defaultDisappearingSeconds: asDisappearingTimer(readNum(res.data, "defaultDisappearingSeconds") ?? state.privacy.defaultDisappearingSeconds),
          phoneNumberSharing: share === "everybody" || share === "contacts" || share === "nobody" ? share : state.privacy.phoneNumberSharing,
        }
      }
      return { ...state.privacy }
    },
    async updatePrivacy(update, signal) {
      const res = await request("PATCH", "/v1/privacy", { ...update }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "PRIVACY_UPDATE_FAILED", "Could not update privacy settings.")
      state.privacy = { ...state.privacy, ...update }
      await persist()
      return { ...state.privacy }
    },
    async updatePin(input, signal) {
      if (input.removePin === true) {
        const res = await request("DELETE", "/v2/pin", input.currentPin === undefined ? {} : { currentPin: input.currentPin }, signal)
        if (res.status >= 400) throw errorFromStatus(res.status, res.data, "PIN_UPDATE_FAILED", "Could not remove Signal PIN.")
        if (state.profile !== undefined) state.profile = { ...state.profile, regLock: false }
        await persist()
        return { pinSet: false, regLock: false }
      }
      const res = await request("PUT", "/v2/pin", {
        ...(input.pin === undefined ? {} : { pin: input.pin }),
        ...(input.currentPin === undefined ? {} : { currentPin: input.currentPin }),
        ...(input.regLock === undefined ? {} : { registrationLock: input.regLock }),
      }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "PIN_UPDATE_FAILED", "Could not update Signal PIN.")
      const regLock = readBool(res.data, "registrationLock") ?? readBool(res.data, "regLock") ?? input.regLock ?? state.profile?.regLock ?? false
      if (state.profile !== undefined) state.profile = { ...state.profile, regLock }
      await persist()
      return { pinSet: readBool(res.data, "pinSet") ?? true, regLock }
    },
    async signOut() {
      stopHttpSockets(state)
      await resetHttpLocalState(state, storage)
    },
    async forget() {
      stopHttpSockets(state)
      await resetHttpLocalState(state, storage)
    },
    close() {
      stopHttpSockets(state)
      state.listeners.clear()
      return Promise.resolve()
    },
    trouble: troubleFromCause,
  }
}

function newInboundChat(chat: string, senderName?: string): SignalChat {
  const kind = chat === "note:self" ? "NoteToSelf" : chat.startsWith("group:") ? "GroupV2" : "DirectChat"
  return {
    chat,
    title: senderName ?? chat,
    kind,
    unread: 0,
    pinned: false,
    muted: false,
    archived: false,
    blocked: false,
    requestState: kind === "DirectChat" ? "PendingRequest" : "Accepted",
    safetyState: kind === "NoteToSelf" ? "Verified" : "Unverified",
    disappearingSeconds: 0,
    isMember: true,
    isAdmin: false,
    adminOnly: false,
  }
}

function handleInboundWsMessage(ctx: HttpServiceCtx, raw: unknown): void {
  const { state, emit, appendMessage, persist } = ctx
  const deliverMessage = (chatRaw: string, senderRaw: string, text: string, timestamp: number, attachments?: readonly SignalAttachment[], out = false, senderName?: string, quote?: { readonly id: number; readonly author?: string; readonly text?: string }, expireTimer?: number) => {
    const chat = normalizeWireChatId(chatRaw)
    const current = state.chats.get(chat) ?? { ...newInboundChat(chat, senderName), ...(out ? { requestState: "Accepted" as const } : {}) }
    const msgId = state.nextMsgId++
    const message: SignalMessage = {
      id: msgId,
      chat,
      senderId: normalizeWireChatId(senderRaw),
      ...(senderName !== undefined && senderName !== "" ? { senderName } : {}),
      timestamp: timestamp > 0 ? timestamp : Date.now(),
      text,
      out,
      reactions: [],
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      ...(quote === undefined ? {} : { replyTo: quote.id, quote: { id: quote.id, author: quote.author ?? senderRaw, text: quote.text ?? "" } }),
      ...(expireTimer === undefined || expireTimer <= 0 ? {} : { expiresInSeconds: expireTimer }),
    }
    state.chats.set(chat, { ...current, unread: current.unread + (out ? 0 : 1) })
    appendMessage(chat, message)
    void persist()
    state.point += 1
    emit({ kind: "message", update: { point: state.point, message, kind: current.kind, isPendingRequest: current.requestState === "PendingRequest" } })
  }

  if (typeof raw === "string") {
    let parsed: Record<string, unknown>
    try { parsed = asRecord(JSON.parse(raw)) } catch { return }
    const type = readStr(parsed, "type") ?? readStr(parsed, "kind") ?? ""
    if (type === "revoked" || type === "unauthorized") {
      emit({ kind: "revoked" })
      return
    }
    if (type === "devices") {
      emit({ kind: "devices" })
      return
    }
    const envelope = asRecord(parsed.envelope ?? parsed)
    const chatRaw = readStr(envelope, "groupId") ?? readStr(envelope, "chat") ?? readStr(envelope, "sourceAci") ?? readStr(envelope, "source") ?? ""
    if (type === "typing" && chatRaw !== "") {
      const chat = normalizeWireChatId(chatRaw)
      const typing = readStr(envelope, "action") === "started" || readBool(envelope, "typing") === true
      const existing = state.chats.get(chat)
      if (existing !== undefined) state.chats.set(chat, { ...existing, typing })
      emit({ kind: "typing", chat, typing })
      return
    }
    if (type === "receipt" && chatRaw !== "") {
      const chat = normalizeWireChatId(chatRaw)
      const receiptType = readStr(envelope, "receiptType")
      const nextStatus = receiptType === "read" ? "read" as const : "delivered" as const
      const rows = state.messages.get(chat)
      if (rows !== undefined) {
        const timestamps = new Set(Array.isArray(envelope.timestamps) ? envelope.timestamps.filter((v): v is number => typeof v === "number") : [])
        state.messages.set(chat, rows.map((m) => (m.out && (timestamps.size === 0 || timestamps.has(m.timestamp) || timestamps.has(m.id)) ? { ...m, receiptStatus: nextStatus } : m)))
        void persist()
      }
      emit(receiptType === "read" ? { kind: "read", chat } : { kind: "changed", chat })
      return
    }
    if (type === "safety" && chatRaw !== "") {
      const chat = normalizeWireChatId(chatRaw)
      const requested = readStr(envelope, "state") === "Verified" ? "Verified" : "Changed"
      if (requested === "Verified") return
      const existing = state.chats.get(chat) ?? newInboundChat(chat, readStr(envelope, "senderName"))
      const newKey = readStr(envelope, "identityKey")
      if (newKey !== undefined && newKey !== "") state.peerIdentityKeys.set(chat, newKey)
      state.safetyNumbers.delete(chat)
      state.chats.set(chat, { ...existing, safetyState: "Changed" })
      void persist()
      emit({ kind: "safety", chat, state: "Changed" })
      return
    }
    const body = readStr(envelope, "body") ?? readStr(envelope, "text") ?? ""
    const rawAttachments = Array.isArray(envelope.attachments) ? envelope.attachments : []
    const attachments: SignalAttachment[] = rawAttachments.flatMap((item) => {
      const rec = asRecord(item)
      const id = readStr(rec, "id")?.trim()
      if (id === undefined || id === "") return []
      return [{
        id,
        mime: normalizeAttachmentMime(readStr(rec, "mime") ?? readStr(rec, "contentType")),
        size: Math.max(0, Math.trunc(readNum(rec, "size") ?? 0)),
        ...(readStr(rec, "fileName") === undefined ? {} : { fileName: readStr(rec, "fileName") }),
        ...(readBool(rec, "voiceNote") === true ? { voiceNote: true } : {}),
        ...(readStr(rec, "caption") === undefined ? {} : { caption: readStr(rec, "caption") }),
      }]
    })
    if (chatRaw !== "" && (body !== "" || attachments.length > 0)) {
      const sender = readStr(envelope, "sourceAci") ?? readStr(envelope, "source") ?? chatRaw
      deliverMessage(chatRaw, sender, body, readNum(envelope, "timestamp") ?? Date.now(), attachments, false, readStr(envelope, "senderName"))
    }
    return
  }
  const applyToMessage = (chatRaw: string, targetSentTimestamp: number, update: (message: SignalMessage) => SignalMessage) => {
    const chat = normalizeWireChatId(chatRaw)
    const rows = state.messages.get(chat) ?? []
    const target = rows.find((row) => row.timestamp === targetSentTimestamp || row.id === targetSentTimestamp)
    if (target === undefined) return
    const updated = update(target)
    if (updated === target) return
    state.messages.set(chat, rows.map((row) => row.id === target.id ? updated : row))
    const current = state.chats.get(chat)
    if (current?.lastMessage?.id === target.id) state.chats.set(chat, { ...current, lastMessage: updated })
    void persist()
    emit({ kind: "changed", chat })
  }

  const handleBinaryBytes = (bytes: Uint8Array) => {
    try {
      const env = decodeSignalEnvelope(bytes)
      if (env.content === undefined) return
      const content = decodeSignalContent(env.content)
      if (content.typingMessage !== undefined) {
        const rawTypingChat = content.typingMessage.groupId ?? env.sourceServiceId ?? ""
        if (rawTypingChat.trim() !== "") {
          emit({ kind: "typing", chat: normalizeWireChatId(rawTypingChat), typing: content.typingMessage.action === 0 })
        }
      }
      if (content.receiptMessage !== undefined && env.sourceServiceId !== undefined && env.sourceServiceId.trim() !== "") {
        const chat = normalizeWireChatId(env.sourceServiceId)
        emit(content.receiptMessage.type === 1 ? { kind: "read", chat } : { kind: "changed", chat })
      }
      if (content.dataMessage !== undefined) {
        const dm = content.dataMessage
        const chat = dm.groupId ?? env.sourceServiceId ?? ""
        const attachments: SignalAttachment[] = (dm.attachments ?? []).flatMap((a) => {
          if (a.id === undefined) return []
          return [{
            id: a.id,
            mime: normalizeAttachmentMime(a.contentType),
            size: a.size ?? 0,
            ...(a.fileName === undefined ? {} : { fileName: a.fileName }),
            ...(a.voiceNote === true ? { voiceNote: true } : {}),
            ...(a.caption === undefined ? {} : { caption: a.caption }),
          }]
        })
        if (chat.trim() !== "" && dm.reaction !== undefined) {
          const reaction = dm.reaction
          applyToMessage(chat, reaction.targetSentTimestamp, (message) => {
            if (reaction.emoji === "") return message
            if (reaction.remove) {
              const reactions = message.reactions.flatMap((entry) => {
                if (entry.chosen || entry.emoji !== reaction.emoji) return [entry]
                return entry.count > 1 ? [{ ...entry, count: entry.count - 1 }] : []
              })
              return reactions.length === message.reactions.length && reactions.every((entry, index) => entry === message.reactions[index]) ? message : { ...message, reactions }
            }
            const existing = message.reactions.find((entry) => !entry.chosen && entry.emoji === reaction.emoji)
            const reactions = existing === undefined
              ? [...message.reactions, { emoji: reaction.emoji, count: 1, chosen: false }]
              : message.reactions.map((entry) => entry === existing ? { ...entry, count: entry.count + 1 } : entry)
            return { ...message, reactions }
          })
        }
        if (chat.trim() !== "" && dm.deleteTargetTimestamp !== undefined) {
          const source = normalizeWireChatId(env.sourceServiceId ?? chat)
          applyToMessage(chat, dm.deleteTargetTimestamp, (message) => message.senderId === source || message.out
            ? { ...message, text: "", deletedForEveryone: true }
            : message)
        }
        if (chat.trim() !== "" && (dm.body !== "" || attachments.length > 0)) {
          deliverMessage(chat, env.sourceServiceId ?? chat, dm.body, dm.timestamp ?? env.timestamp, attachments, false, undefined, dm.quote, dm.expireTimer)
        }
      }
      if (content.editMessage !== undefined) {
        const edit = content.editMessage
        const chat = edit.groupId ?? env.sourceServiceId ?? ""
        if (chat.trim() !== "") {
          const source = normalizeWireChatId(env.sourceServiceId ?? chat)
          applyToMessage(chat, edit.targetSentTimestamp, (message) => message.senderId === source || message.out
            ? { ...message, text: edit.body, editCount: (message.editCount ?? 0) + 1, editedAt: env.timestamp > 0 ? env.timestamp : Date.now() }
            : message)
        }
      }
      if (content.syncSentMessage !== undefined) {
        const sent = content.syncSentMessage
        const chat = sent.groupId ?? sent.destinationServiceId ?? sent.destinationE164 ?? ""
        const attachments: SignalAttachment[] = (sent.attachments ?? []).flatMap((a) => {
          if (a.id === undefined) return []
          return [{
            id: a.id,
            mime: normalizeAttachmentMime(a.contentType),
            size: a.size ?? 0,
            ...(a.fileName === undefined ? {} : { fileName: a.fileName }),
            ...(a.voiceNote === true ? { voiceNote: true } : {}),
            ...(a.caption === undefined ? {} : { caption: a.caption }),
          }]
        })
        const timestamp = sent.timestamp ?? env.timestamp
        const alreadyStored = (state.messages.get(normalizeWireChatId(chat)) ?? []).some((row) => row.out && row.timestamp === timestamp && row.text === sent.body)
        if (chat.trim() !== "" && !alreadyStored && (sent.body !== "" || attachments.length > 0)) {
          deliverMessage(chat, state.profile?.aci ?? "aci:self", sent.body, timestamp, attachments, true)
        }
      }
    } catch { return }
  }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    handleBinaryBytes(bytes)
    return
  }
  if (typeof Blob !== "undefined" && raw instanceof Blob) {
    void raw.arrayBuffer().then((buf) => handleBinaryBytes(new Uint8Array(buf))).catch(() => undefined)
  }
}

function httpChatMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "chats" | "chat" | "createChat" | "pinChat" | "muteChat" | "archiveChat" | "blockChat"
  | "clearChat" | "deleteChat" | "pinMessage" | "respondRequest" | "setDisappearing" | "history" | "search"
> {
  const { state, request, emit, persist } = ctx

  return {
    chats(query) {
      return Promise.resolve(filterChatsPage([...state.chats.values()], query))
    },
    chat(chat) { return Promise.resolve(state.chats.get(chat)) },
    async createChat(recipient, title) {
      const id = recipient.startsWith("aci:") || recipient.startsWith("group:") || recipient === "note:self" ? normalizeWireChatId(recipient) : `aci:${recipient.replace(/[^A-Za-z0-9_-]/g, "")}`
      const existing = state.chats.get(id)
      if (existing !== undefined) return existing
      const created: SignalChat = {
        chat: id,
        title: title ?? recipient,
        kind: id === "note:self" ? "NoteToSelf" : id.startsWith("group:") ? "GroupV2" : "DirectChat",
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        blocked: false,
        requestState: "Accepted",
        safetyState: id === "note:self" ? "Verified" : "Unverified",
        disappearingSeconds: state.privacy.defaultDisappearingSeconds,
        isMember: true,
        isAdmin: id.startsWith("group:"),
        adminOnly: false,
      }
      state.chats.set(id, created)
      await persist()
      emit({ kind: "changed", chat: id })
      return created
    },
    async pinChat(chat, pinned) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      state.chats.set(chat, { ...c, pinned })
      await persist()
      emit({ kind: "changed", chat })
    },
    async muteChat(chat, muted, mutedUntil) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      if (muted && mutedUntil !== undefined) {
        state.chats.set(chat, { ...c, muted: true, mutedUntil })
      } else {
        const { mutedUntil: _dropped, ...rest } = c
        state.chats.set(chat, { ...rest, muted })
      }
      await persist()
      emit({ kind: "changed", chat })
    },
    async archiveChat(chat, archived) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      state.chats.set(chat, { ...c, archived })
      await persist()
      emit({ kind: "changed", chat })
    },
    async blockChat(chat, blocked, signal) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      const res = blocked
        ? await request("POST", "/v1/blocklist", { aci: chat }, signal)
        : await request("DELETE", `/v1/blocklist/${encodeURIComponent(chat)}`, undefined, signal)
      if (res.status >= 400 && res.status !== 404) throw errorFromStatus(res.status, res.data, "BLOCK_FAILED", "Could not update block status.")
      state.chats.set(chat, { ...c, blocked, requestState: blocked ? "Blocked" : "Accepted" })
      await persist()
      emit({ kind: "changed", chat })
    },
    async clearChat(chat) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      state.messages.set(chat, [])
      const { lastMessage: _dropped, ...rest } = c
      state.chats.set(chat, { ...rest, unread: 0 })
      await persist()
      emit({ kind: "changed", chat })
    },
    async deleteChat(chat) {
      if (!state.chats.has(chat)) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      state.chats.delete(chat)
      state.messages.delete(chat)
      await persist()
      emit({ kind: "changed", chat })
    },
    async pinMessage(chat, message, pinnedUntil) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      if (message === null) {
        const { pinnedMessageId: _pid, pinnedUntil: _pu, ...rest } = c
        state.chats.set(chat, rest)
      } else {
        const rows = state.messages.get(chat) ?? []
        if (!rows.some((m) => m.id === message)) throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
        state.chats.set(chat, { ...c, pinnedMessageId: message, ...(pinnedUntil === undefined ? {} : { pinnedUntil }) })
      }
      await persist()
      emit({ kind: "changed", chat })
    },
    async respondRequest(chat, decision, signal) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      if (decision === "accept") state.chats.set(chat, { ...c, requestState: "Accepted", blocked: false })
      else if (decision === "block") {
        const res = await request("POST", "/v1/blocklist", { aci: chat }, signal)
        if (res.status >= 400 && res.status !== 404) throw errorFromStatus(res.status, res.data, "BLOCK_FAILED", "Could not block sender.")
        state.chats.set(chat, { ...c, requestState: "Blocked", blocked: true })
      } else {
        state.chats.delete(chat)
        state.messages.delete(chat)
      }
      await persist()
      emit({ kind: "changed", chat })
    },
    async setDisappearing(chat, seconds, signal) {
      const c = state.chats.get(chat)
      if (c === undefined) throw new SignalWireError(404, "CHAT_NOT_FOUND", "Chat not found.")
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", expireTimer: seconds }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "TIMER_FAILED", "Could not update disappearing messages timer.")
      state.chats.set(chat, { ...c, disappearingSeconds: seconds })
      await persist()
      emit({ kind: "changed", chat })
    },
    history(chat, cursor, limit) {
      const rows = (state.messages.get(chat) ?? []).filter((m) => m.deletedForMe !== true)
      const page = paginateSlice(rows, cursor, limit)
      return Promise.resolve({
        messages: page.items,
        cursor: page.cursor,
        unread: state.chats.get(chat)?.unread ?? 0,
        readUpTo: rows[0]?.id ?? 0,
      })
    },
    search(text, chat, cursor, limit) {
      const needle = text.toLowerCase()
      const hits: SignalMessage[] = []
      for (const [chatId, rows] of state.messages.entries()) {
        if (chat !== "" && chatId !== chat) continue
        for (const msg of rows) if (msg.deletedForMe !== true && msg.text.toLowerCase().includes(needle)) hits.push(msg)
      }
      const page = paginateSlice(hits, cursor, limit)
      const matchedChats = [...new Set(page.items.map((m) => m.chat))].flatMap((id) => { const f = state.chats.get(id); return f === undefined ? [] : [f] })
      return Promise.resolve({ messages: page.items, chats: matchedChats, cursor: page.cursor })
    },
  }
}

function httpMessageMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "send" | "reply" | "forward" | "react" | "edit" | "remove"
  | "markRead" | "sendTyping" | "uploadAttachment" | "getAttachment"
> {
  const { state, request, requestBinary, emit, appendMessage, persist } = ctx

  function resolveAttachments(attachmentIds: readonly string[]): SignalAttachment[] {
    if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new SignalWireError(400, "INVALID_ARGUMENT", `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`)
    }
    const resolved: SignalAttachment[] = []
    for (const id of attachmentIds) {
      const entry = state.attachments.get(id)
      if (entry === undefined) throw new SignalWireError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found.")
      resolved.push({
        id: entry.data.id,
        mime: entry.data.mime,
        size: entry.size,
        ...(entry.data.fileName === undefined ? {} : { fileName: entry.data.fileName }),
        ...(entry.data.voiceNote === true ? { voiceNote: true } : {}),
        ...(entry.data.caption === undefined ? {} : { caption: entry.data.caption }),
      })
    }
    return resolved
  }

  return {
    async send(chat, text, _key, attachmentIds, signal, observeReceipt) {
      const current = requireComposableHttpChat(state, chat, "sending")
      const resolvedAttachments = resolveAttachments(attachmentIds)
      if (text.trim() === "" && resolvedAttachments.length === 0) {
        throw new SignalWireError(400, "INVALID_ARGUMENT", "Enter a message or attach a file.")
      }
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, {
        type: "data",
        body: text,
        attachments: serializeWireAttachments(resolvedAttachments),
      }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "SEND_FAILED", "Could not send message.")
      const id = state.nextMsgId++
      observeReceipt?.(id)
      const msg = appendMessage(chat, {
        id,
        chat,
        senderId: state.profile?.aci ?? "aci:self",
        senderName: state.profile?.displayName || "You",
        timestamp: Date.now(),
        text,
        out: true,
        reactions: [],
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        ...(current !== undefined && current.disappearingSeconds > 0 ? { expiresInSeconds: current.disappearingSeconds } : {}),
        receiptStatus: "sent",
      })
      await persist()
      emit({ kind: "changed", chat })
      return msg
    },
    async reply(chat, replyTo, text, _key, attachmentIds, signal, observeReceipt) {
      requireComposableHttpChat(state, chat, "replying")
      const resolvedAttachments = resolveAttachments(attachmentIds)
      if (text.trim() === "" && resolvedAttachments.length === 0) {
        throw new SignalWireError(400, "INVALID_ARGUMENT", "Enter a reply or attach a file.")
      }
      const quoted = (state.messages.get(chat) ?? []).find((m) => m.id === replyTo)
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, {
        type: "data",
        body: text,
        quote: { id: replyTo, text: quoted?.text ?? "" },
        ...(resolvedAttachments.length > 0 ? { attachments: serializeWireAttachments(resolvedAttachments) } : {}),
      }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "SEND_FAILED", "Could not send reply.")
      const id = state.nextMsgId++
      observeReceipt?.(id)
      const msg = appendMessage(chat, {
        id,
        chat,
        senderId: state.profile?.aci ?? "aci:self",
        senderName: state.profile?.displayName || "You",
        timestamp: Date.now(),
        text,
        out: true,
        replyTo,
        ...(quoted === undefined ? {} : { quote: { id: quoted.id, author: quoted.senderName ?? quoted.senderId, text: quoted.text } }),
        reactions: [],
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        receiptStatus: "sent",
      })
      await persist()
      emit({ kind: "changed", chat })
      return msg
    },
    async forward(fromChat, toChat, message, signal) {
      requireComposableHttpChat(state, toChat, "forwarding")
      const source = (state.messages.get(fromChat) ?? []).find((m) => m.id === message)
      if (source === undefined || source.deletedForMe === true || source.deletedForEveryone === true) {
        throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
      }
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(toChat)}`, {
        type: "data",
        body: source.text,
        ...(source.attachments !== undefined && source.attachments.length > 0 ? { attachments: serializeWireAttachments(source.attachments) } : {}),
      }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "SEND_FAILED", "Could not forward message.")
      const id = state.nextMsgId++
      const forwarded = appendMessage(toChat, {
        id,
        chat: toChat,
        senderId: state.profile?.aci ?? "aci:self",
        senderName: state.profile?.displayName || "You",
        timestamp: Date.now(),
        text: source.text,
        out: true,
        reactions: [],
        ...(source.attachments === undefined ? {} : { attachments: source.attachments }),
        receiptStatus: "sent",
        forwarded: true,
      })
      await persist()
      emit({ kind: "changed", chat: toChat })
      return forwarded
    },
    async react(chat, message, emoji, signal) {
      requireComposableHttpChat(state, chat, "reacting")
      const rows = state.messages.get(chat) ?? []
      const target = rows.find((m) => m.id === message)
      if (target === undefined) throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", reaction: { targetSentTimestamp: message, emoji, remove: emoji === "" } }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "REACT_FAILED", "Could not send reaction.")
      const cleared = target.reactions.filter((r) => !r.chosen && r.emoji !== emoji)
      const updated: SignalMessage = { ...target, reactions: emoji === "" ? target.reactions.filter((r) => !r.chosen) : [...cleared, { emoji, count: 1, chosen: true }] }
      state.messages.set(chat, rows.map((m) => m.id === message ? updated : m))
      await persist()
      emit({ kind: "changed", chat })
      return updated
    },
    async edit(chat, message, text, signal) {
      requireComposableHttpChat(state, chat, "editing")
      const rows = state.messages.get(chat) ?? []
      const target = rows.find((m) => m.id === message)
      if (target === undefined || !target.out) throw new SignalWireError(403, "EDIT_FORBIDDEN", "Only your own messages can be edited.")
      if ((target.editCount ?? 0) >= 10) throw new SignalWireError(409, "EDIT_LIMIT_REACHED", "This message has reached the edit limit.")
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", edit: { targetSentTimestamp: message, body: text } }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "EDIT_FAILED", "Could not edit message.")
      const updated: SignalMessage = { ...target, text, editCount: (target.editCount ?? 0) + 1, editedAt: Date.now() }
      state.messages.set(chat, rows.map((m) => m.id === message ? updated : m))
      await persist()
      emit({ kind: "changed", chat })
      return updated
    },
    async remove(chat, message, forEveryone, signal) {
      const rows = state.messages.get(chat) ?? []
      const target = rows.find((m) => m.id === message)
      if (target === undefined) throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
      if (forEveryone) {
        requireComposableHttpChat(state, chat, "deleting for everyone")
        if (!target.out) throw new SignalWireError(403, "DELETE_FORBIDDEN", "Only your own messages can be deleted for everyone.")
        const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "data", deleteForEveryone: { targetSentTimestamp: message } }, signal)
        if (res.status >= 400) throw errorFromStatus(res.status, res.data, "DELETE_FAILED", "Could not delete message for everyone.")
        state.messages.set(chat, rows.map((m) => m.id === message ? { ...m, text: "", deletedForEveryone: true } : m))
      } else {
        state.messages.set(chat, rows.map((m) => m.id === message ? { ...m, deletedForMe: true } : m))
      }
      await persist()
      emit({ kind: "changed", chat })
    },
    async markRead(chat, upTo, signal) {
      const current = state.chats.get(chat)
      if (current === undefined || current.requestState !== "Accepted") return { unread: current?.unread ?? 0, readUpTo: 0 }
      if (state.privacy.readReceipts) {
        const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "receipt", receiptType: "read", timestamps: [upTo] }, signal)
        if (res.status >= 400) throw errorFromStatus(res.status, res.data, "READ_RECEIPT_FAILED", "Could not send read receipt.")
      }
      state.chats.set(chat, { ...current, unread: 0 })
      await persist()
      emit({ kind: "read", chat })
      return { unread: 0, readUpTo: upTo }
    },
    async sendTyping(chat, typing, signal) {
      if (!state.privacy.typingIndicators) return
      const res = await request("PUT", `/v1/messages/${encodeURIComponent(chat)}`, { type: "typing", action: typing ? "started" : "stopped" }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "TYPING_FAILED", "Could not send typing indicator.")
    },
    async uploadAttachment(mime, base64, fileName, options, signal) {
      const decoded = decodeValidatedBase64(base64, signalMaxAttachmentBytes)
      const cleanB64 = base64.replace(/\s+/g, "")
      const res = await request("POST", "/v1/attachments", {
        mime,
        base64: cleanB64,
        ...(fileName === undefined ? {} : { fileName }),
        ...(options?.voiceNote === true ? { voiceNote: true } : {}),
        ...(options?.caption === undefined ? {} : { caption: options.caption }),
      }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "ATTACHMENT_REJECTED", "Could not upload attachment.")
      const stored: SignalAttachmentData = {
        id: readStr(res.data, "id") ?? randomUUID(),
        mime,
        base64: cleanB64,
        ...(fileName === undefined ? {} : { fileName }),
        ...(options?.voiceNote === true ? { voiceNote: true } : {}),
        ...(options?.caption === undefined ? {} : { caption: options.caption }),
      }
      storeCachedAttachment(state.attachments, stored.id, stored, decoded.length)
      return stored
    },
    async getAttachment(id, signal) {
      const cached = state.attachments.get(id)
      if (cached !== undefined) return cached.data
      const res = await requestBinary(`/v1/attachments/${encodeURIComponent(id)}`, signal)
      if (res.status >= 400) {
        let parsed: Record<string, unknown>
        try { parsed = asRecord(JSON.parse(res.bytes.toString("utf8"))) } catch { parsed = {} }
        throw errorFromStatus(res.status, parsed, "ATTACHMENT_NOT_FOUND", "Attachment not found.")
      }
      if (res.contentType.toLowerCase().includes("application/json")) {
        let data: Record<string, unknown>
        try {
          data = asRecord(JSON.parse(res.bytes.toString("utf8")))
        } catch {
          throw new SignalWireError(502, "SIGNAL_MALFORMED_JSON", "Signal attachment response was not valid JSON.")
        }
        const mime = normalizeAttachmentMime(readStr(data, "mime") ?? readStr(data, "contentType"))
        const base64 = readStr(data, "base64") ?? readStr(data, "dataBase64") ?? ""
        const decodedSize = base64 !== "" ? decodeValidatedBase64(base64, signalMaxAttachmentBytes).length : 0
        const fileName = readStr(data, "fileName") ?? readStr(data, "filename")
        const found: SignalAttachmentData = {
          id,
          mime,
          base64,
          ...(fileName === undefined || fileName === "" ? {} : { fileName }),
        }
        storeCachedAttachment(state.attachments, id, found, decodedSize)
        return found
      }
      const mime = normalizeAttachmentMime(res.contentType)
      const base64 = res.bytes.toString("base64")
      const found: SignalAttachmentData = { id, mime, base64 }
      storeCachedAttachment(state.attachments, id, found, res.bytes.length)
      return found
    },
  }
}

function httpSyncMethods(ctx: HttpServiceCtx): Pick<SignalUserApi, "catchUp" | "listen"> {
  const { origin, state, emit } = ctx

  function startWebsocketLoop(): void {
    if (state.wsAbort !== undefined) return
    const abort = new AbortController()
    state.wsAbort = abort
    void (async () => {
      let backoffMs = WS_INITIAL_BACKOFF_MS
      while (!abort.signal.aborted && state.listeners.size > 0) {
        if (state.profile === undefined || state.password === undefined || state.password === "") {
          await delayWithAbort(WS_INITIAL_BACKOFF_MS, abort.signal)
          continue
        }
        const login = state.profile.deviceId > 1 ? `${state.profile.aci}.${state.profile.deviceId}` : state.profile.aci
        const params = new URLSearchParams({ login, password: state.password })
        const url = wsUrlOf(origin, `/v1/websocket/?${params.toString()}`)
        const closedCode = await new Promise<number>((resolve) => {
          let settled = false
          let ws: WebSocket
          try {
            ws = new WebSocket(url)
            ws.binaryType = "arraybuffer"
          } catch {
            resolve(1006)
            return
          }
          state.activeWs = ws
          const finish = (code: number) => {
            if (settled) return
            settled = true
            abort.signal.removeEventListener("abort", onAbort)
            if (state.activeWs === ws) state.activeWs = undefined
            resolve(code)
          }
          const onAbort = () => {
            try { ws.close() } catch { state.activeWs = undefined }
            finish(1000)
          }
          abort.signal.addEventListener("abort", onAbort, { once: true })
          ws.addEventListener("open", () => { backoffMs = WS_INITIAL_BACKOFF_MS })
          ws.addEventListener("message", (event) => handleInboundWsMessage(ctx, event.data))
          ws.addEventListener("close", (event) => finish(event.code))
          ws.addEventListener("error", () => finish(1006))
        })
        if (abort.signal.aborted || state.listeners.size === 0) break
        if (closedCode === 4001 || closedCode === 4003 || closedCode === 4401) {
          emit({ kind: "revoked" })
          break
        }
        await delayWithAbort(backoffMs, abort.signal)
        backoffMs = Math.min(WS_MAX_BACKOFF_MS, backoffMs * 2)
      }
      if (state.wsAbort === abort) state.wsAbort = undefined
    })()
  }

  return {
    catchUp() { return Promise.resolve({ point: state.point }) },
    listen(receive) {
      state.listeners.add(receive)
      startWebsocketLoop()
      return Promise.resolve(() => {
        state.listeners.delete(receive)
        if (state.listeners.size === 0) {
          state.wsAbort?.abort()
          state.wsAbort = undefined
        }
      })
    },
  }
}

function httpGroupSafetyMethods(ctx: HttpServiceCtx): Pick<
  SignalUserApi,
  | "createGroup" | "updateGroup" | "addGroupMembers" | "removeGroupMember" | "leaveGroup"
  | "setGroupInviteLink" | "joinGroupByLink" | "safetyNumber" | "verifySafetyNumber"
> {
  const { state, request, emit, persist } = ctx

  return {
    async createGroup(title, members, disappearingSeconds, adminOnly, signal) {
      const res = await request("POST", "/v2/groups", { title, members, disappearingSeconds, adminOnly }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_CREATE_FAILED", "Could not create group.")
      const rawId = readStr(res.data, "id") ?? `group:${randomUUID().replace(/-/g, "").slice(0, 16)}`
      const chat = rawId.startsWith("group:") ? rawId : `group:${rawId}`
      const created: SignalChat = {
        chat,
        title,
        kind: "GroupV2",
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        blocked: false,
        requestState: "Accepted",
        safetyState: "Verified",
        disappearingSeconds,
        isMember: true,
        isAdmin: true,
        adminOnly,
        memberCount: members.length + 1,
        members: members.map((aci) => ({ aci, role: "member" })),
      }
      state.chats.set(chat, created)
      await persist()
      emit({ kind: "changed", chat })
      return created
    },
    async updateGroup(id, update, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can edit this group.")
      const res = await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, update, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_UPDATE_FAILED", "Could not update group.")
      const updated: SignalChat = {
        ...current,
        title: update.title ?? current.title,
        ...(update.description !== undefined ? { description: update.description } : {}),
        adminOnly: update.adminOnly ?? current.adminOnly,
        members: (current.members ?? []).map((m) =>
          update.promoteAdmin === m.aci ? { ...m, role: "admin" as const }
            : update.demoteAdmin === m.aci ? { ...m, role: "member" as const }
              : m),
      }
      state.chats.set(id, updated)
      await persist()
      emit({ kind: "changed", chat: id })
      return updated
    },
    async addGroupMembers(id, members, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can add members.")
      const res = await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { addMembers: members }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_UPDATE_FAILED", "Could not add group members.")
      const merged = [...(current.members ?? []), ...members.filter((aci) => !(current.members ?? []).some((m) => m.aci === aci)).map((aci) => ({ aci, role: "member" as const }))]
      const updated: SignalChat = { ...current, members: merged, memberCount: merged.length + 1 }
      state.chats.set(id, updated)
      await persist()
      emit({ kind: "changed", chat: id })
      return updated
    },
    async removeGroupMember(id, aci, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can remove members.")
      const res = await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { removeMembers: [aci] }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_UPDATE_FAILED", "Could not remove group member.")
      const remaining = (current.members ?? []).filter((m) => m.aci !== aci)
      const updated: SignalChat = { ...current, members: remaining, memberCount: remaining.length + 1 }
      state.chats.set(id, updated)
      await persist()
      emit({ kind: "changed", chat: id })
      return updated
    },
    async leaveGroup(id, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      const res = await request("PATCH", `/v2/groups/${encodeURIComponent(id)}`, { leave: true }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_UPDATE_FAILED", "Could not leave group.")
      state.chats.set(id, { ...current, isMember: false })
      await persist()
      emit({ kind: "changed", chat: id })
    },
    async setGroupInviteLink(id, input, signal) {
      const current = state.chats.get(id)
      if (current === undefined || current.kind !== "GroupV2") throw new SignalWireError(404, "GROUP_NOT_FOUND", "Group not found.")
      if (current.adminOnly && !current.isAdmin) throw new SignalWireError(403, "ADMIN_REQUIRED", "Only group admins can manage invite links.")
      const res = await request("POST", `/v2/groups/${encodeURIComponent(id)}/invite-link`, { ...input }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_UPDATE_FAILED", "Could not update group invite link.")
      const inviteLink = readStr(res.data, "inviteLink") ?? (input.enabled ? `https://signal.group/#${randomBytes(12).toString("base64url")}` : "")
      const result: SignalGroupInviteLink = {
        chat: id,
        inviteLink,
        enabled: readBool(res.data, "enabled") ?? input.enabled,
        requiresApproval: readBool(res.data, "requiresApproval") ?? (input.requiresApproval === true),
      }
      state.chats.set(id, {
        ...current,
        inviteLink: result.inviteLink,
        inviteLinkEnabled: result.enabled,
        inviteLinkRequiresApproval: result.requiresApproval,
      })
      await persist()
      emit({ kind: "changed", chat: id })
      return result
    },
    async joinGroupByLink(inviteLink, signal) {
      const res = await request("POST", "/v2/groups/join", { inviteLink }, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "GROUP_JOIN_FAILED", "Could not join group.")
      const group = asRecord(res.data.group ?? res.data)
      const rawId = readStr(group, "id") ?? `group:${randomUUID().replace(/-/g, "").slice(0, 16)}`
      const chat = rawId.startsWith("group:") ? rawId : `group:${rawId}`
      const joined: SignalChat = {
        chat,
        title: readStr(group, "title") ?? "Signal Group",
        kind: "GroupV2",
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        blocked: false,
        requestState: "Accepted",
        safetyState: "Verified",
        disappearingSeconds: asDisappearingTimer(readNum(group, "disappearingSeconds")),
        isMember: true,
        isAdmin: false,
        adminOnly: readBool(group, "adminOnly") === true,
        inviteLink,
        inviteLinkEnabled: true,
      }
      state.chats.set(chat, joined)
      await persist()
      emit({ kind: "changed", chat })
      return joined
    },
    async safetyNumber(chat, signal) {
      const localAci = state.profile?.aci ?? "aci:self"
      const localKey = state.identityPublicKey ?? localAci
      let peerKey = state.peerIdentityKeys.get(chat)
      const serverRes = await request("GET", `/v1/safety-number/${encodeURIComponent(chat)}`, undefined, signal).catch(() => undefined)
      if (serverRes !== undefined && serverRes.status === 200) {
        const remoteKey = readStr(serverRes.data, "remoteIdentityKey") ?? readStr(serverRes.data, "identityKey")
        if (remoteKey !== undefined && remoteKey !== "") {
          peerKey = remoteKey
          state.peerIdentityKeys.set(chat, remoteKey)
        }
        const digits60 = readStr(serverRes.data, "digits60") ?? readStr(serverRes.data, "safetyNumber")
        if (digits60 !== undefined && digits60 !== "") {
          const entry: SignalSafetyNumber = {
            chat,
            digits60,
            fingerprint: readStr(serverRes.data, "fingerprint") ?? digits60.replace(/\s+/g, "").slice(0, 32),
            state: state.chats.get(chat)?.safetyState ?? "Unverified",
          }
          state.safetyNumbers.set(chat, entry)
          return entry
        }
      }
      if (peerKey === undefined) {
        const keysRes = await request("GET", `/v2/keys/${encodeURIComponent(chat)}`, undefined, signal).catch(() => undefined)
        const remoteKey = keysRes !== undefined && keysRes.status === 200 ? readStr(keysRes.data, "identityKey") : undefined
        if (remoteKey !== undefined && remoteKey !== "") {
          peerKey = remoteKey
          state.peerIdentityKeys.set(chat, remoteKey)
        }
      }
      const computed = computeSafetyNumber60(localKey, peerKey ?? chat, localAci, chat)
      const entry: SignalSafetyNumber = { chat, digits60: computed.digits60, fingerprint: computed.fingerprint, state: state.chats.get(chat)?.safetyState ?? "Unverified" }
      state.safetyNumbers.set(chat, entry)
      return entry
    },
    async verifySafetyNumber(chat, signal) {
      const res = await request("POST", `/v1/safety-number/${encodeURIComponent(chat)}/acknowledge`, {}, signal)
      if (res.status >= 400) throw errorFromStatus(res.status, res.data, "SAFETY_VERIFY_FAILED", "Could not verify safety number.")
      const localAci = state.profile?.aci ?? "aci:self"
      const localKey = state.identityPublicKey ?? localAci
      const peerKey = readStr(res.data, "remoteIdentityKey") ?? state.peerIdentityKeys.get(chat) ?? chat
      const computed = computeSafetyNumber60(localKey, peerKey, localAci, chat)
      const digits60 = readStr(res.data, "digits60") ?? readStr(res.data, "safetyNumber") ?? computed.digits60
      const verified: SignalSafetyNumber = {
        chat,
        digits60,
        fingerprint: readStr(res.data, "fingerprint") ?? computed.fingerprint,
        state: "Verified",
        verifiedAt: Date.now(),
      }
      state.safetyNumbers.set(chat, verified)
      const current = state.chats.get(chat)
      if (current !== undefined) state.chats.set(chat, { ...current, safetyState: "Verified" })
      await persist()
      emit({ kind: "safety", chat, state: "Verified" })
      return verified
    },
  }
}

export function createSignalServiceHttpApi(
  baseUrl: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  storage?: SignalBackendStorage,
): SignalUserApi {
  const ctx = makeHttpContext(parseSignalServiceUrl(baseUrl), timeoutMs, storage)
  return {
    ...registrationAndLinkMethods(ctx),
    ...migrationAndAccountSettingsMethods(ctx),
    ...httpChatMethods(ctx),
    ...httpMessageMethods(ctx),
    ...httpGroupSafetyMethods(ctx),
    ...httpSyncMethods(ctx),
  }
}
