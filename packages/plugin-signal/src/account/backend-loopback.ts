// spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests"; spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely"; spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import { randomBytes } from "node:crypto"
import http from "node:http"
import {
  signalMaxAttachmentBytes,
  type AccountMode,
  type ChatKind,
  type RequestState,
  type SafetyState,
  type SignalAccountProfile,
  type SignalAttachment,
  type SignalAttachmentMime,
  type SignalChat,
  type SignalDevice,
  type SignalDisappearingTimer,
  type SignalGroupInviteLink,
  type SignalMessage,
  type SignalPrivacySettings,
  type SignalSafetyNumber,
} from "@elizaos/plugin-signal-client"
import type { SignalAccountUpdate, SignalAuthResult, SignalUserApi } from "./api.vibe"
import {
  BARE_UUID_RE,
  CACHED_ATTACHMENT_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_BRIDGE_MSG_IDS,
  MAX_CACHED_ATTACHMENTS,
  MAX_CACHED_MESSAGES_PER_CHAT,
  MAX_RESPONSE_BYTES,
  MEDIA_TIMEOUT_MS,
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
  readBool,
  readNum,
  readStr,
  savePersistedState,
  troubleFromCause,
  wipePersistedState,
  type SignalBackendStorage,
} from "./backend-shared.ts"
import { SignalWireError, decodeValidatedBase64 } from "./wire.ts"

const EVENT_POLL_INTERVAL_MS = 750

interface StagedLoopbackAttachment {
  readonly id: string
  readonly mime: SignalAttachmentMime
  readonly base64: string
  readonly fileName?: string
  readonly voiceNote?: boolean
  readonly caption?: string
  readonly stagedAt: number
}

interface LoopbackChatOverlay {
  readonly pinned?: boolean
  readonly muted?: boolean
  readonly mutedUntil?: number
  readonly archived?: boolean
  readonly blocked?: boolean
  readonly requestState?: RequestState
  readonly bridgeRequestState?: RequestState
  readonly safetyState?: SafetyState
  readonly disappearingSeconds?: SignalDisappearingTimer
  readonly pinnedMessageId?: number
  readonly pinnedUntil?: number
  readonly unreadBaseline?: number
}

interface LoopbackState {
  profile?: SignalAccountProfile
  privacy: SignalPrivacySettings
  lastDeviceName: string
  autoAdoptSuppressed: boolean
  bridgeDisconnected: boolean
  linkedDevices: SignalDevice[]
  chats: Map<string, SignalChat>
  bridgeChatIds: Map<string, string>
  chatOverlays: Map<string, LoopbackChatOverlay>
  messages: Map<string, SignalMessage[]>
  deletedMessageIds: Map<string, Set<number>>
  stagedAttachments: Map<string, StagedLoopbackAttachment>
  safetyNumbers: Map<string, SignalSafetyNumber>
  bridgeMsgIdToNum: Map<string, number>
  numToBridgeMsgId: Map<number, string>
  point: number
  lastEventSeq: number
  pollAbort?: AbortController
  listeners: Set<(update: SignalAccountUpdate) => void>
  overlaysLoaded: boolean
}

type BridgeMethod = "GET" | "POST" | "PATCH" | "DELETE" | "PUT"

interface LoopbackCtx {
  readonly state: LoopbackState
  readonly timeoutMs: number
  readonly storage: SignalBackendStorage | undefined
  readonly bridgeJson: (
    method: BridgeMethod,
    endpoint: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    overrideTimeoutMs?: number,
  ) => Promise<Record<string, unknown>>
  readonly emit: (update: SignalAccountUpdate) => void
  readonly persistOverlays: () => Promise<void>
  readonly hydrateOverlays: () => Promise<void>
}

function parseLoopbackUrl(raw: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "Signal bridge URL is not valid.")
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username !== "" || parsed.password !== "") {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "Signal bridge URL must target http://127.0.0.1:<port>.")
  }
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_URL", "Signal bridge URL must include a valid port.")
  }
  return parsed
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
  while (state.bridgeMsgIdToNum.size >= MAX_BRIDGE_MSG_IDS) {
    const oldestKey = state.bridgeMsgIdToNum.keys().next().value
    if (oldestKey === undefined) break
    const oldestNum = state.bridgeMsgIdToNum.get(oldestKey)
    state.bridgeMsgIdToNum.delete(oldestKey)
    if (oldestNum !== undefined) state.numToBridgeMsgId.delete(oldestNum)
  }
  state.bridgeMsgIdToNum.set(key, candidate)
  state.numToBridgeMsgId.set(candidate, key)
  return candidate
}

function toBridgeMessageId(id: number, state: LoopbackState): string | number {
  return state.numToBridgeMsgId.get(id) ?? id
}

function chatAccess(
  overlay: LoopbackChatOverlay | undefined,
  kind?: ChatKind,
  remote?: LoopbackChatOverlay,
): Pick<SignalChat, "blocked" | "requestState" | "safetyState"> {
  const requestState = overlay?.requestState
    ?? (overlay?.blocked === true || remote?.blocked === true || remote?.requestState === "Blocked" ? "Blocked" : remote?.requestState ?? "Accepted")
  return {
    blocked: requestState === "Blocked",
    requestState,
    safetyState: overlay?.safetyState === "Changed" || remote?.safetyState === "Changed"
      ? "Changed"
      : overlay?.safetyState ?? remote?.safetyState ?? (kind === "NoteToSelf" ? "Verified" : "Unverified"),
  }
}

async function lookupLoopbackChat(ctx: LoopbackCtx, wire: string, signal: AbortSignal): Promise<SignalChat | undefined> {
  if (!ctx.state.chats.has(wire)) await fetchBridgeChats(ctx, 200, signal)
  return ctx.state.chats.get(wire)
}

async function requireComposableLoopbackChat(ctx: LoopbackCtx, wire: string, signal: AbortSignal, verb: string): Promise<void> {
  const { state } = ctx
  const local = chatAccess(state.chatOverlays.get(wire))
  const current = local.safetyState === "Changed" || local.requestState !== "Accepted" ? undefined : await lookupLoopbackChat(ctx, wire, signal)
  const access = chatAccess(state.chatOverlays.get(wire), current?.kind, current)
  if (access.safetyState === "Changed") {
    throw new SignalWireError(409, "SAFETY_NUMBER_CHANGED", `Safety number changed. Verify before ${verb}.`)
  }
  if (access.requestState !== "Accepted") {
    throw new SignalWireError(409, "REQUEST_NOT_ACCEPTED", `Accept the message request before ${verb}.`)
  }
}

function resolveStagedAttachments(state: LoopbackState, attachmentIds: readonly string[]): StagedLoopbackAttachment[] {
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new SignalWireError(400, "INVALID_ARGUMENT", `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`)
  }
  if (new Set(attachmentIds).size !== attachmentIds.length) {
    throw new SignalWireError(400, "INVALID_ARGUMENT", "Duplicate attachment IDs are not allowed.")
  }
  const resolved: StagedLoopbackAttachment[] = []
  for (const attId of attachmentIds) {
    const staged = state.stagedAttachments.get(attId)
    if (staged === undefined) {
      throw new SignalWireError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found.")
    }
    resolved.push(staged)
  }
  return resolved
}

function mergeCachedMessages(existing: readonly SignalMessage[], incoming: readonly SignalMessage[]): SignalMessage[] {
  const byId = new Map<number, SignalMessage>()
  for (const m of existing) byId.set(m.id, m)
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, MAX_CACHED_MESSAGES_PER_CHAT)
}

function decodeOverlayRecord(raw: unknown): LoopbackChatOverlay {
  const rec = asRecord(raw)
  const req = readStr(rec, "requestState")
  const bridgeReq = readStr(rec, "bridgeRequestState")
  const safety = readStr(rec, "safetyState")
  const timer = readNum(rec, "disappearingSeconds")
  const mutedUntil = readNum(rec, "mutedUntil")
  const pinnedMessageId = readNum(rec, "pinnedMessageId")
  const pinnedUntil = readNum(rec, "pinnedUntil")
  const unreadBaseline = readNum(rec, "unreadBaseline")
  return {
    ...(readBool(rec, "pinned") === undefined ? {} : { pinned: readBool(rec, "pinned") }),
    ...(readBool(rec, "muted") === undefined ? {} : { muted: readBool(rec, "muted") }),
    ...(mutedUntil !== undefined && mutedUntil >= 0 ? { mutedUntil: Math.trunc(mutedUntil) } : {}),
    ...(readBool(rec, "archived") === undefined ? {} : { archived: readBool(rec, "archived") }),
    ...(readBool(rec, "blocked") === undefined ? {} : { blocked: readBool(rec, "blocked") }),
    ...(req === "Accepted" || req === "PendingRequest" || req === "Blocked" ? { requestState: req } : {}),
    ...(bridgeReq === "PendingRequest" || bridgeReq === "Blocked" ? { bridgeRequestState: bridgeReq } : {}),
    ...(safety === "Unverified" || safety === "Verified" || safety === "Changed" ? { safetyState: safety } : {}),
    ...(timer !== undefined ? { disappearingSeconds: asDisappearingTimer(timer) } : {}),
    ...(pinnedMessageId !== undefined && pinnedMessageId > 0 ? { pinnedMessageId: Math.trunc(pinnedMessageId) } : {}),
    ...(pinnedUntil !== undefined && pinnedUntil >= 0 ? { pinnedUntil: Math.trunc(pinnedUntil) } : {}),
    ...(unreadBaseline !== undefined && unreadBaseline >= 0 ? { unreadBaseline: Math.trunc(unreadBaseline) } : {}),
  }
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
  const voiceNote = readBool(rec, "voiceNote")
  const caption = readStr(rec, "caption")?.trim()
  return {
    id,
    mime,
    size,
    ...(fileName !== undefined && fileName !== "" ? { fileName } : {}),
    ...(width !== undefined && width > 0 ? { width: Math.trunc(width) } : {}),
    ...(height !== undefined && height > 0 ? { height: Math.trunc(height) } : {}),
    ...(duration !== undefined && duration > 0 ? { duration: Math.trunc(duration) } : {}),
    ...(voiceNote === true ? { voiceNote: true } : {}),
    ...(caption !== undefined && caption !== "" ? { caption } : {}),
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
  const rawReactions = Array.isArray(rec.reactions) ? rec.reactions : []
  const reactions = rawReactions.flatMap((item) => {
    const r = asRecord(item)
    const emoji = readStr(r, "emoji")?.trim()
    if (emoji === undefined || emoji === "") return []
    return [{ emoji, count: Math.max(1, Math.trunc(readNum(r, "count") ?? 1)), chosen: readBool(r, "chosen") === true }]
  })
  const replyTo = readNum(rec, "replyTo")
  const editCount = readNum(rec, "editCount")
  const editedAt = readNum(rec, "editedAt")
  const deletedForEveryone = readBool(rec, "deletedForEveryone")
  const deletedForMe = readBool(rec, "deletedForMe")
  const forwarded = readBool(rec, "forwarded")
  const rawReceipt = readStr(rec, "receiptStatus")
  const receiptStatus = rawReceipt === "sending" || rawReceipt === "sent" || rawReceipt === "delivered" || rawReceipt === "read" || rawReceipt === "failed"
    ? rawReceipt
    : (out ? "sent" : undefined)
  return {
    id,
    chat: wireChat,
    senderId,
    ...(senderName !== undefined && senderName !== "" ? { senderName } : {}),
    timestamp,
    text,
    out,
    ...(replyTo !== undefined && replyTo > 0 ? { replyTo: Math.trunc(replyTo) } : {}),
    ...(editCount !== undefined && editCount > 0 ? { editCount: Math.trunc(editCount) } : {}),
    ...(editedAt !== undefined && editedAt > 0 ? { editedAt: Math.trunc(editedAt) } : {}),
    reactions,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(receiptStatus === undefined ? {} : { receiptStatus }),
    ...(deletedForMe === true ? { deletedForMe: true } : {}),
    ...(deletedForEveryone === true ? { deletedForEveryone: true } : {}),
    ...(forwarded === true ? { forwarded: true } : {}),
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
  const remote = decodeOverlayRecord(rec)
  if (rec.requestState !== remote.requestState || rec.safetyState !== remote.safetyState || rec.blocked !== remote.blocked) return undefined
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
  const description = readStr(rec, "description")?.trim()
  const inviteLink = readStr(rec, "inviteLink")?.trim()
  const memberCount = readNum(rec, "memberCount")
  const rawMembers = Array.isArray(rec.members) ? rec.members : undefined
  const members = rawMembers?.flatMap((item) => {
    const m = asRecord(item)
    const mAci = readStr(m, "aci")?.trim()
    if (mAci === undefined || mAci === "") return []
    const mName = readStr(m, "name")?.trim()
    const mPhone = readStr(m, "phone")?.trim()
    const role: "admin" | "member" = readStr(m, "role") === "admin" ? "admin" : "member"
    return [{
      aci: normalizeWireChatId(mAci),
      ...(mName === undefined || mName === "" ? {} : { name: mName }),
      ...(mPhone === undefined || mPhone === "" ? {} : { phone: mPhone }),
      role,
    }]
  })
  const chat: SignalChat = {
    chat: wireId,
    title,
    kind,
    ...(phone !== undefined && phone !== "" ? { phone } : {}),
    ...(aci !== undefined ? { aci } : {}),
    unread,
    pinned: overlay?.pinned ?? (readBool(rec, "pinned") === true),
    muted: overlay?.muted ?? (readBool(rec, "muted") === true),
    ...(overlay?.mutedUntil !== undefined ? { mutedUntil: overlay.mutedUntil } : {}),
    archived: overlay?.archived ?? (readBool(rec, "archived") === true),
    ...chatAccess(overlay, kind, remote),
    disappearingSeconds: overlay?.disappearingSeconds ?? asDisappearingTimer(readNum(rec, "disappearingSeconds")),
    isMember: readBool(rec, "isMember") ?? true,
    isAdmin: readBool(rec, "isAdmin") ?? (kind === "GroupV2"),
    adminOnly: readBool(rec, "adminOnly") ?? false,
    ...(description === undefined || description === "" ? {} : { description }),
    ...(inviteLink === undefined || inviteLink === "" ? {} : { inviteLink }),
    ...(readBool(rec, "inviteLinkEnabled") === undefined ? {} : { inviteLinkEnabled: readBool(rec, "inviteLinkEnabled") }),
    ...(readBool(rec, "inviteLinkRequiresApproval") === undefined ? {} : { inviteLinkRequiresApproval: readBool(rec, "inviteLinkRequiresApproval") }),
    ...(overlay?.pinnedMessageId !== undefined ? { pinnedMessageId: overlay.pinnedMessageId } : {}),
    ...(overlay?.pinnedUntil !== undefined ? { pinnedUntil: overlay.pinnedUntil } : {}),
    ...(memberCount !== undefined && memberCount >= 0 ? { memberCount: Math.trunc(memberCount) } : {}),
    ...(members !== undefined ? { members } : {}),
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
  const displayName = readStr(body, "displayName")?.trim() || deviceName
  const about = readStr(body, "about")?.trim()
  const aboutEmoji = readStr(body, "aboutEmoji")?.trim()
  const username = readStr(body, "username")?.trim()
  const profile: SignalAccountProfile = {
    aci,
    ...(pni !== undefined && pni !== "" ? { pni } : {}),
    ...(phone !== undefined && phone !== "" ? { phone } : {}),
    displayName,
    ...(about !== undefined && about !== "" ? { about } : {}),
    ...(aboutEmoji !== undefined && aboutEmoji !== "" ? { aboutEmoji } : {}),
    ...(username !== undefined && username !== "" ? { username } : {}),
    deviceId,
    deviceName,
    mode,
    regLock: readBool(body, "regLock") === true,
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
    throw new SignalWireError(500, "SIGNAL_INVALID_BRIDGE_TOKEN", "Signal bridge token is invalid.")
  }
  const port = Number(url.port)
  const basePath = url.pathname.replace(/\/+$/, "")
  const hostHeader = `127.0.0.1:${port}`

  return (method, endpoint, body, signal, overrideTimeoutMs) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8")
    const effectiveTimeout = overrideTimeoutMs ?? defaultTimeoutMs
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SignalWireError(499, "ABORTED", "Request cancelled."))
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
              settle(() => reject(new SignalWireError(502, "BRIDGE_RESPONSE_TOO_LARGE", "Response exceeded size limit.")))
              return
            }
            chunks.push(chunk)
          })
          res.on("error", (err) => {
            settle(() => reject(new SignalWireError(502, "BRIDGE_UNREACHABLE", err.message)))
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
              const rawCode = readStr(parsed, "code")
              const code = status === 401 ? "UNAUTHORIZED" : (rawCode ?? "UPSTREAM_ERROR")
              settle(() => reject(new SignalWireError(
                status >= 400 ? status : 502,
                code,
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
        settle(() => reject(new SignalWireError(499, "ABORTED", "Request cancelled.")))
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

function loopbackUnsupported(feature: string): SignalWireError {
  return new SignalWireError(501, "BRIDGE_UNSUPPORTED", `${feature} is not supported on this linked device.`)
}

async function callBridgeOrUnsupported<T>(feature: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof SignalWireError && (err.status === 404 || err.status === 501)) {
      throw loopbackUnsupported(feature)
    }
    throw err
  }
}

function isBridgeNotFound(err: unknown): boolean {
  return err instanceof SignalWireError && (err.status === 404 || err.status === 501)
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
      ...(patch.mutedUntil === undefined ? {} : { mutedUntil: patch.mutedUntil }),
      ...(patch.archived === undefined ? {} : { archived: patch.archived }),
      ...(patch.blocked === undefined ? {} : { blocked: patch.blocked }),
      ...(patch.requestState === undefined ? {} : { requestState: patch.requestState }),
      ...(patch.safetyState === undefined ? {} : { safetyState: patch.safetyState }),
      ...(patch.disappearingSeconds === undefined ? {} : { disappearingSeconds: patch.disappearingSeconds }),
      ...(patch.pinnedMessageId === undefined ? {} : { pinnedMessageId: patch.pinnedMessageId }),
      ...(patch.pinnedUntil === undefined ? {} : { pinnedUntil: patch.pinnedUntil }),
    })
  }
  return wire
}

function pruneStagedAttachments(state: LoopbackState, now: number): void {
  for (const [id, entry] of state.stagedAttachments.entries()) {
    if (now - entry.stagedAt > CACHED_ATTACHMENT_TTL_MS) state.stagedAttachments.delete(id)
  }
  while (state.stagedAttachments.size >= MAX_CACHED_ATTACHMENTS) {
    const oldest = state.stagedAttachments.keys().next().value
    if (oldest === undefined) break
    state.stagedAttachments.delete(oldest)
  }
}

function loopbackAccountMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "registerStart" | "registerCaptcha" | "registerResend" | "registerVerify" | "registerIdentity" | "saveProfilePin"
  | "startLinkQr" | "pollProvisioning" | "finishLink" | "listDevices" | "sendProvisionEnvelope" | "unlinkDevice"
  | "submitSvr2Pin" | "startTransferSession" | "applyTransfer" | "abortTransfer" | "importBackup"
  | "cancelOnboarding" | "probeLinkedSession" | "restore" | "updateProfile" | "privacy" | "updatePrivacy" | "updatePin"
  | "signOut" | "forget" | "close" | "trouble"
> {
  const { state, bridgeJson, emit, hydrateOverlays, persistOverlays, storage } = ctx

  function applyAuth(auth: SignalAuthResult): SignalAuthResult {
    state.profile = auth.profile
    state.linkedDevices = [...auth.linkedDevices]
    state.lastDeviceName = auth.profile.deviceName
    return auth
  }

  function clearLocalState(): void {
    state.pollAbort?.abort()
    state.pollAbort = undefined
    state.profile = undefined
    state.linkedDevices = []
    state.chats.clear()
    state.bridgeChatIds.clear()
    state.chatOverlays.clear()
    state.messages.clear()
    state.deletedMessageIds.clear()
    state.stagedAttachments.clear()
    state.safetyNumbers.clear()
    state.bridgeMsgIdToNum.clear()
    state.numToBridgeMsgId.clear()
    state.overlaysLoaded = false
  }

  async function disconnectBridgeOnce(): Promise<void> {
    state.autoAdoptSuppressed = true
    clearLocalState()
    await wipePersistedState(storage)
    if (state.bridgeDisconnected) return
    state.bridgeDisconnected = true
    await bridgeJson("POST", "/disconnect", { wipe: true }).catch(() => {
      state.bridgeDisconnected = false
    })
  }

  return {
    registerStart: () => Promise.reject(loopbackUnsupported("Creating a new primary account")),
    registerCaptcha: () => Promise.reject(loopbackUnsupported("Primary registration CAPTCHA")),
    registerResend: () => Promise.reject(loopbackUnsupported("Primary registration resend")),
    registerVerify: () => Promise.reject(loopbackUnsupported("Primary registration verification")),
    registerIdentity: () => Promise.reject(loopbackUnsupported("Primary registration")),
    saveProfilePin: () => Promise.reject(loopbackUnsupported("Primary profile PIN")),
    async startLinkQr(deviceName, signal) {
      const resolvedName = deviceName.trim() !== "" ? deviceName.trim() : "Alpha Phone"
      state.lastDeviceName = resolvedName
      const body = await bridgeJson("POST", "/link/start", { deviceName: resolvedName }, signal)
      const provisioningUuid = readStr(body, "provisioningUuid")
      const provisioningUri = readStr(body, "provisioningUri")
      const expiresAt = readNum(body, "expiresAt")
      if (provisioningUuid === undefined || provisioningUri === undefined || expiresAt === undefined) {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Incomplete link response from Signal bridge.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      return { provisioningUuid, provisioningUri, expiresAt: Math.trunc(expiresAt) }
    },
    async pollProvisioning(signal) {
      const body = await bridgeJson("GET", "/status", undefined, signal)
      return readBool(body, "connected") === true || readBool(body, "provisioned") === true
    },
    async finishLink(deviceName, signal) {
      const resolvedName = deviceName.trim() !== "" ? deviceName.trim() : state.lastDeviceName
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, resolvedName, true)
      if (auth === undefined) {
        throw new SignalWireError(409, "LINK_PENDING", "Waiting for your primary phone to approve the link.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      await hydrateOverlays()
      return applyAuth(auth)
    },
    async probeLinkedSession(signal) {
      if (state.autoAdoptSuppressed) return undefined
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
      if (auth === undefined) return undefined
      await hydrateOverlays()
      return applyAuth(auth)
    },
    async restore(_session, signal) {
      const body = await bridgeJson("GET", "/status", undefined, signal)
      const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
      if (auth === undefined) {
        throw new SignalWireError(401, "SESSION_REVOKED", "This device is no longer linked to Signal.")
      }
      state.autoAdoptSuppressed = false
      state.bridgeDisconnected = false
      await hydrateOverlays()
      return applyAuth(auth)
    },
    async updateProfile(update, signal) {
      const body = await callBridgeOrUnsupported("Updating profile", () => bridgeJson("PATCH", "/profile", { ...update }, signal))
      const base = state.profile ?? {
        aci: "aci:self",
        displayName: update.displayName ?? state.lastDeviceName,
        deviceId: 2,
        deviceName: state.lastDeviceName,
        mode: "LinkedDevice" as const,
        regLock: false,
      }
      const next: SignalAccountProfile = {
        ...base,
        displayName: readStr(body, "displayName") ?? update.displayName ?? base.displayName,
        ...(readStr(body, "about") !== undefined ? { about: readStr(body, "about") } : update.about !== undefined ? { about: update.about } : base.about !== undefined ? { about: base.about } : {}),
        ...(readStr(body, "aboutEmoji") !== undefined ? { aboutEmoji: readStr(body, "aboutEmoji") } : update.aboutEmoji !== undefined ? { aboutEmoji: update.aboutEmoji } : base.aboutEmoji !== undefined ? { aboutEmoji: base.aboutEmoji } : {}),
        ...(readStr(body, "avatar") !== undefined ? { avatar: readStr(body, "avatar") } : update.avatar !== undefined ? { avatar: update.avatar } : base.avatar !== undefined ? { avatar: base.avatar } : {}),
        ...(readStr(body, "username") !== undefined ? { username: readStr(body, "username") } : update.username !== undefined ? { username: update.username } : base.username !== undefined ? { username: base.username } : {}),
      }
      state.profile = next
      return next
    },
    async privacy(signal) {
      try {
        const body = await bridgeJson("GET", "/privacy", undefined, signal)
        const share = readStr(body, "phoneNumberSharing")
        state.privacy = {
          readReceipts: readBool(body, "readReceipts") ?? state.privacy.readReceipts,
          typingIndicators: readBool(body, "typingIndicators") ?? state.privacy.typingIndicators,
          linkPreviews: readBool(body, "linkPreviews") ?? state.privacy.linkPreviews,
          sealedSender: readBool(body, "sealedSender") ?? state.privacy.sealedSender,
          defaultDisappearingSeconds: asDisappearingTimer(readNum(body, "defaultDisappearingSeconds") ?? state.privacy.defaultDisappearingSeconds),
          phoneNumberSharing: share === "everybody" || share === "contacts" || share === "nobody" ? share : state.privacy.phoneNumberSharing,
        }
      } catch (err) {
        if (!isBridgeNotFound(err)) throw err
      }
      return { ...state.privacy }
    },
    async updatePrivacy(update, signal) {
      try {
        await bridgeJson("PATCH", "/privacy", { ...update }, signal)
      } catch (err) {
        if (!isBridgeNotFound(err)) throw err
      }
      state.privacy = { ...state.privacy, ...update }
      await persistOverlays()
      return { ...state.privacy }
    },
    updatePin: (input, signal) => callBridgeOrUnsupported("PIN management", async () => {
      const body = await bridgeJson("POST", "/pin", { ...input }, signal)
      return { pinSet: readBool(body, "pinSet") ?? true, regLock: readBool(body, "regLock") ?? (input.regLock === true) }
    }),
    async listDevices(signal) {
      try {
        const devBody = await bridgeJson("GET", "/devices", undefined, signal)
        if (Array.isArray(devBody.devices)) {
          const parsed: SignalDevice[] = []
          for (const item of devBody.devices) {
            const rec = asRecord(item)
            const id = readNum(rec, "deviceId") ?? readNum(rec, "id")
            if (id !== undefined && id > 0) {
              parsed.push({
                deviceId: Math.trunc(id),
                name: readStr(rec, "name") ?? `Device ${Math.trunc(id)}`,
                isPrimary: readBool(rec, "isPrimary") ?? (Math.trunc(id) === 1),
                createdAt: readNum(rec, "createdAt") ?? readNum(rec, "created") ?? Date.now(),
                lastSeenAt: readNum(rec, "lastSeenAt") ?? readNum(rec, "lastSeen") ?? Date.now(),
              })
            }
          }
          if (parsed.length > 0) {
            state.linkedDevices = parsed
            return [...state.linkedDevices]
          }
        }
      } catch (err) {
        if (!isBridgeNotFound(err)) throw err
      }
      const body = await bridgeJson("GET", "/status", undefined, signal).catch(() => undefined)
      if (body !== undefined) {
        const auth = decodeBridgeStatusAuth(body, state.lastDeviceName, false)
        if (auth !== undefined) applyAuth(auth)
      }
      return [...state.linkedDevices]
    },
    sendProvisionEnvelope: () => Promise.reject(loopbackUnsupported("Linking companion devices")),
    async unlinkDevice(deviceId, signal) {
      if (deviceId <= 1) throw new SignalWireError(403, "CANNOT_UNLINK_PRIMARY", "Primary device cannot be unlinked.")
      await callBridgeOrUnsupported("Unlinking devices", () => bridgeJson("POST", "/devices/unlink", { deviceId }, signal))
      state.linkedDevices = state.linkedDevices.filter((d) => d.deviceId !== deviceId)
      emit({ kind: "devices" })
      return [...state.linkedDevices]
    },
    submitSvr2Pin: () => Promise.reject(loopbackUnsupported("PIN recovery")),
    startTransferSession: () => Promise.reject(loopbackUnsupported("Direct device transfer")),
    applyTransfer: () => Promise.reject(loopbackUnsupported("Direct device transfer")),
    abortTransfer: () => Promise.resolve(),
    importBackup: () => Promise.reject(loopbackUnsupported("Encrypted backup import")),
    cancelOnboarding: () => Promise.resolve(),
    signOut: disconnectBridgeOnce,
    forget: disconnectBridgeOnce,
    close() {
      state.pollAbort?.abort()
      state.pollAbort = undefined
      state.listeners.clear()
      state.stagedAttachments.clear()
      return Promise.resolve()
    },
    trouble: troubleFromCause,
  }
}

async function fetchBridgeChats(ctx: LoopbackCtx, limit: number, signal: AbortSignal): Promise<Map<string, SignalChat>> {
  const { state, bridgeJson, persistOverlays } = ctx
  const body = await bridgeJson("GET", `/chats?limit=${limit}`, undefined, signal)
  if (!Array.isArray(body.chats)) {
    throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge chat list response is incomplete.")
  }
  const chats = new Map<string, SignalChat>()
  let changed = false
  let malformed = false
  for (const item of body.chats) {
    const chat = decodeBridgeChat(item, state)
    if (chat === undefined) {
      malformed = true
      continue
    }
    const overlay = state.chatOverlays.get(chat.chat)
    const remote = chatAccess(undefined, chat.kind, decodeOverlayRecord(item))
    const rotated = chat.safetyState === "Changed" && overlay?.safetyState !== "Changed"
    const moved = remote.requestState !== (overlay?.bridgeRequestState ?? "Accepted")
    const restricted = moved && remote.requestState !== "Accepted" && overlay?.requestState !== remote.requestState
    if (rotated || moved) {
      if (rotated) state.safetyNumbers.delete(chat.chat)
      applyLoopbackOverlay(state, chat.chat, {
        ...(rotated ? { safetyState: "Changed" } : {}),
        ...(moved ? { bridgeRequestState: remote.requestState } : {}),
        ...(restricted ? { requestState: remote.requestState, blocked: remote.blocked } : {}),
      })
      changed = true
    }
    chats.set(chat.chat, state.chats.get(chat.chat) ?? chat)
  }
  if (changed) await persistOverlays()
  if (malformed) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge returned an invalid chat.")
  return chats
}

function loopbackChatListMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "chats" | "chat" | "createChat" | "pinChat" | "muteChat" | "archiveChat" | "blockChat"
  | "clearChat" | "deleteChat" | "pinMessage" | "respondRequest" | "setDisappearing"
> {
  const { state, bridgeJson, emit, persistOverlays } = ctx
  return {
    async chats(query, signal) {
      const fetchLimit = Math.min(200, Math.max(50, query.limit))
      const decoded = await fetchBridgeChats(ctx, fetchLimit, signal)
      const localOnly: SignalChat[] = []
      for (const [wireId, localChat] of state.chats.entries()) {
        if (!decoded.has(wireId)) localOnly.push(localChat)
      }
      return filterChatsPage([...[...localOnly].reverse(), ...decoded.values()], query)
    },
    chat: (chat, signal) => lookupLoopbackChat(ctx, normalizeWireChatId(chat), signal),
    async createChat(recipient, title, signal) {
      const trimmed = recipient.trim()
      const wireId = normalizeWireChatId(trimmed)
      const bridgeId = toBridgeChatId(wireId, state.bridgeChatIds)
      state.bridgeChatIds.set(wireId, bridgeId)
      const existing = await lookupLoopbackChat(ctx, wireId, signal)
      if (existing !== undefined) return existing
      const kind: ChatKind = wireId === "note:self" ? "NoteToSelf" : wireId.startsWith("group:") ? "GroupV2" : "DirectChat"
      const created: SignalChat = {
        chat: wireId,
        title: title?.trim() || trimmed,
        kind,
        unread: 0,
        pinned: false,
        muted: false,
        archived: false,
        ...chatAccess(state.chatOverlays.get(wireId), kind),
        disappearingSeconds: state.privacy.defaultDisappearingSeconds,
        isMember: true,
        isAdmin: kind === "GroupV2",
        adminOnly: false,
      }
      state.chats.set(wireId, created)
      emit({ kind: "changed", chat: wireId })
      return created
    },
    async pinChat(chat, pinned, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/pin`, { pinned }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      applyLoopbackOverlay(state, wire, { pinned })
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async muteChat(chat, muted, mutedUntil, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try {
        await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/mute`, muted && mutedUntil !== undefined ? { muted: true, mutedUntil } : { muted }, signal)
      } catch (err) { if (!isBridgeNotFound(err)) throw err }
      if (muted && mutedUntil !== undefined) {
        applyLoopbackOverlay(state, wire, { muted: true, mutedUntil })
      } else {
        const prev = state.chatOverlays.get(wire) ?? {}
        const { mutedUntil: _droppedOverlay, ...restOverlay } = prev
        state.chatOverlays.set(wire, { ...restOverlay, muted })
        const existing = state.chats.get(wire)
        if (existing !== undefined) {
          const { mutedUntil: _droppedChat, ...restChat } = existing
          state.chats.set(wire, { ...restChat, muted })
        }
      }
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async archiveChat(chat, archived, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/archive`, { archived }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      applyLoopbackOverlay(state, wire, { archived })
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async blockChat(chat, blocked, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/block`, { blocked }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      applyLoopbackOverlay(state, wire, { blocked, requestState: blocked ? "Blocked" : "Accepted" })
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async clearChat(chat, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/clear`, {}, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      state.messages.set(wire, [])
      const existing = state.chats.get(wire)
      if (existing !== undefined) {
        const { lastMessage: _dropped, ...rest } = existing
        state.chats.set(wire, { ...rest, unread: 0 })
      }
      emit({ kind: "changed", chat: wire })
    },
    async deleteChat(chat, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("DELETE", `/chats/${encodeURIComponent(bridgeChat)}`, undefined, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      state.chats.delete(wire)
      state.messages.delete(wire)
      state.chatOverlays.delete(wire)
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async pinMessage(chat, message, pinnedUntil, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const bridgeMsg = message === null ? null : toBridgeMessageId(message, state)
      try {
        await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/pin-message`, { message: bridgeMsg, ...(pinnedUntil === undefined ? {} : { pinnedUntil }) }, signal)
      } catch (err) { if (!isBridgeNotFound(err)) throw err }
      const prev = state.chatOverlays.get(wire) ?? {}
      if (message === null) {
        const { pinnedMessageId: _id, pinnedUntil: _until, ...rest } = prev
        state.chatOverlays.set(wire, rest)
        const existing = state.chats.get(wire)
        if (existing !== undefined) {
          const { pinnedMessageId: _cid, pinnedUntil: _cuntil, ...chatRest } = existing
          state.chats.set(wire, chatRest)
        }
      } else {
        applyLoopbackOverlay(state, wire, { pinnedMessageId: message, ...(pinnedUntil === undefined ? {} : { pinnedUntil }) })
      }
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async respondRequest(chat, decision, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      if (decision === "block") {
        try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/block`, { blocked: true }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
        applyLoopbackOverlay(state, wire, { requestState: "Blocked", blocked: true })
      } else if (decision === "accept") {
        applyLoopbackOverlay(state, wire, { requestState: "Accepted", blocked: false })
      } else {
        try { await bridgeJson("DELETE", `/chats/${encodeURIComponent(bridgeChat)}`, undefined, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
        state.chats.delete(wire)
        state.messages.delete(wire)
      }
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
    async setDisappearing(chat, seconds, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", `/chats/${encodeURIComponent(bridgeChat)}/disappearing`, { seconds }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      applyLoopbackOverlay(state, wire, { disappearingSeconds: seconds })
      await persistOverlays()
      emit({ kind: "changed", chat: wire })
    },
  }
}

function loopbackGroupAndSafetyMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "createGroup" | "updateGroup" | "addGroupMembers" | "removeGroupMember" | "leaveGroup"
  | "setGroupInviteLink" | "joinGroupByLink" | "safetyNumber" | "verifySafetyNumber"
> {
  const { state, bridgeJson, emit, persistOverlays } = ctx
  return {
    async createGroup(title, members, disappearingSeconds, adminOnly, signal) {
      const body = await callBridgeOrUnsupported("Creating groups", () => bridgeJson("POST", "/groups", { title, members, disappearingSeconds, adminOnly }, signal))
      const decoded = decodeBridgeChat(body.group ?? body.chat ?? body, state)
      if (decoded === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Could not read created group.")
      emit({ kind: "changed", chat: decoded.chat })
      return decoded
    },
    async updateGroup(id, update, signal) {
      const wire = normalizeWireChatId(id)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Updating groups", () => bridgeJson("PATCH", `/groups/${encodeURIComponent(bridgeChat)}`, { ...update }, signal))
      const decoded = decodeBridgeChat(body.group ?? body.chat ?? { id: bridgeChat, kind: "GroupV2", ...state.chats.get(wire), ...update }, state)
      if (decoded === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Could not read updated group.")
      emit({ kind: "changed", chat: decoded.chat })
      return decoded
    },
    async addGroupMembers(id, members, signal) {
      const wire = normalizeWireChatId(id)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Adding group members", () => bridgeJson("POST", `/groups/${encodeURIComponent(bridgeChat)}/members`, { members }, signal))
      const decoded = decodeBridgeChat(body.group ?? body.chat ?? state.chats.get(wire), state)
      if (decoded === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Could not update group members.")
      emit({ kind: "changed", chat: decoded.chat })
      return decoded
    },
    async removeGroupMember(id, aci, signal) {
      const wire = normalizeWireChatId(id)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Removing group members", () => bridgeJson("DELETE", `/groups/${encodeURIComponent(bridgeChat)}/members/${encodeURIComponent(aci)}`, undefined, signal))
      const decoded = decodeBridgeChat(body.group ?? body.chat ?? state.chats.get(wire), state)
      if (decoded === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Could not remove group member.")
      emit({ kind: "changed", chat: decoded.chat })
      return decoded
    },
    async leaveGroup(id, signal) {
      const wire = normalizeWireChatId(id)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      await callBridgeOrUnsupported("Leaving groups", () => bridgeJson("POST", `/groups/${encodeURIComponent(bridgeChat)}/leave`, {}, signal))
      const existing = state.chats.get(wire)
      if (existing !== undefined) state.chats.set(wire, { ...existing, isMember: false })
      emit({ kind: "changed", chat: wire })
    },
    async setGroupInviteLink(id, input, signal) {
      const wire = normalizeWireChatId(id)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Group invite links", () => bridgeJson("POST", `/groups/${encodeURIComponent(bridgeChat)}/invite-link`, { ...input }, signal))
      const inviteLink = readStr(body, "inviteLink") ?? ""
      const result: SignalGroupInviteLink = {
        chat: wire,
        inviteLink,
        enabled: readBool(body, "enabled") ?? input.enabled,
        requiresApproval: readBool(body, "requiresApproval") ?? (input.requiresApproval === true),
      }
      const existing = state.chats.get(wire)
      if (existing !== undefined) {
        state.chats.set(wire, {
          ...existing,
          inviteLink: result.inviteLink,
          inviteLinkEnabled: result.enabled,
          inviteLinkRequiresApproval: result.requiresApproval,
        })
      }
      emit({ kind: "changed", chat: wire })
      return result
    },
    async joinGroupByLink(inviteLink, signal) {
      const body = await callBridgeOrUnsupported("Joining groups by link", () => bridgeJson("POST", "/groups/join", { inviteLink }, signal))
      const decoded = decodeBridgeChat(body.group ?? body.chat ?? body, state)
      if (decoded === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Could not join group.")
      emit({ kind: "changed", chat: decoded.chat })
      return decoded
    },
    async safetyNumber(chat, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Safety numbers", () =>
        bridgeJson("GET", `/safety-number/${encodeURIComponent(bridgeChat)}`, undefined, signal),
      )
      const rawState = readStr(body, "state")
      if (rawState === "Changed" && state.chatOverlays.get(wire)?.safetyState !== "Changed") {
        state.safetyNumbers.delete(wire)
        applyLoopbackOverlay(state, wire, { safetyState: "Changed" })
        await persistOverlays()
      }
      const digits60 = readStr(body, "digits60")
      if (digits60 === undefined || digits60 === "") {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge safety number response is incomplete.")
      }
      const fingerprint = readStr(body, "fingerprint")
      const current = state.chats.get(wire)
      const access = chatAccess(state.chatOverlays.get(wire), current?.kind, current)
      const safetyState = access.safetyState === "Changed" || (rawState !== "Verified" && rawState !== "Unverified")
        ? access.safetyState
        : rawState
      const entry: SignalSafetyNumber = {
        chat: wire,
        digits60,
        fingerprint: fingerprint ?? digits60.replace(/\s+/g, "").slice(0, 32),
        state: safetyState,
      }
      state.safetyNumbers.set(wire, entry)
      return entry
    },
    async verifySafetyNumber(chat, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const body = await callBridgeOrUnsupported("Safety number verification", () =>
        bridgeJson("POST", `/safety-number/${encodeURIComponent(bridgeChat)}/verify`, {}, signal),
      )
      const confirmed = readStr(body, "state")
      const verifiedFlag = readBool(body, "verified")
      if (verifiedFlag === false || (confirmed === undefined ? verifiedFlag !== true : confirmed !== "Verified")) {
        if (confirmed === "Changed") {
          applyLoopbackOverlay(state, wire, { safetyState: "Changed" })
          state.safetyNumbers.delete(wire)
          await persistOverlays()
        }
        throw new SignalWireError(409, "SAFETY_VERIFY_FAILED", "Safety number verification was not confirmed.")
      }
      const existing = state.safetyNumbers.get(wire)
      const digits60 = readStr(body, "digits60") ?? existing?.digits60
      if (digits60 === undefined || digits60 === "") {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge safety number verification response is incomplete.")
      }
      const fingerprint = readStr(body, "fingerprint") ?? existing?.fingerprint ?? digits60.replace(/\s+/g, "").slice(0, 32)
      const verified: SignalSafetyNumber = {
        chat: wire,
        digits60,
        fingerprint,
        state: "Verified",
        verifiedAt: Date.now(),
      }
      state.safetyNumbers.set(wire, verified)
      applyLoopbackOverlay(state, wire, { safetyState: "Verified" })
      await persistOverlays()
      emit({ kind: "safety", chat: wire, state: "Verified" })
      return verified
    },
  }
}

async function handleBridgeEventItem(raw: unknown, ctx: LoopbackCtx): Promise<void> {
  const { state, emit, persistOverlays } = ctx
  const rec = asRecord(raw)
  const seq = readNum(rec, "seq")
  if (seq !== undefined && seq > state.lastEventSeq) state.lastEventSeq = Math.trunc(seq)
  const type = readStr(rec, "type") ?? readStr(rec, "kind") ?? ""
  if (type === "revoked" || type === "disconnected") {
    emit({ kind: "revoked" })
    return
  }
  if (type === "devices") {
    emit({ kind: "devices" })
    return
  }
  const rawChat = readStr(rec, "chatId") ?? readStr(rec, "chat")
  const wireChat = rawChat !== undefined && rawChat.trim() !== "" ? normalizeWireChatId(rawChat) : ""
  if (type === "typing" && wireChat !== "") {
    emit({ kind: "typing", chat: wireChat, typing: readBool(rec, "typing") === true })
    return
  }
  if (type === "safety" && wireChat !== "") {
    if (readStr(rec, "state") === "Verified") return
    applyLoopbackOverlay(state, wireChat, { safetyState: "Changed" })
    state.safetyNumbers.delete(wireChat)
    await persistOverlays()
    emit({ kind: "safety", chat: wireChat, state: "Changed" })
    return
  }
  if (type === "read" && wireChat !== "") {
    const prev = state.chatOverlays.get(wireChat) ?? {}
    const current = state.chats.get(wireChat)
    if (current !== undefined) {
      state.chatOverlays.set(wireChat, { ...prev, unreadBaseline: (prev.unreadBaseline ?? 0) + current.unread })
      state.chats.set(wireChat, { ...current, unread: 0 })
    }
    emit({ kind: "read", chat: wireChat })
    return
  }
  if (type === "message") {
    const msg = decodeBridgeMessage(rec.message ?? rec, wireChat, state)
    if (msg === undefined) return
    const existingRows = state.messages.get(msg.chat) ?? []
    if (!existingRows.some((m) => m.id === msg.id)) {
      state.messages.set(msg.chat, [msg, ...existingRows].slice(0, MAX_CACHED_MESSAGES_PER_CHAT))
    }
    const existingChat = state.chats.get(msg.chat)
    const kind = existingChat?.kind ?? (msg.chat === "note:self" ? "NoteToSelf" : msg.chat.startsWith("group:") ? "GroupV2" : "DirectChat")
    const isPendingRequest = existingChat === undefined && kind === "DirectChat" && !msg.out && state.chatOverlays.get(msg.chat)?.requestState === undefined
    if (existingChat === undefined) {
      state.chats.set(msg.chat, {
        chat: msg.chat,
        title: msg.senderName ?? msg.chat,
        kind,
        unread: msg.out ? 0 : 1,
        pinned: false,
        muted: false,
        archived: false,
        ...chatAccess(state.chatOverlays.get(msg.chat), kind, isPendingRequest ? { requestState: "PendingRequest" } : undefined),
        disappearingSeconds: 0,
        isMember: true,
        isAdmin: false,
        adminOnly: false,
        lastMessage: msg,
      })
      if (isPendingRequest) {
        applyLoopbackOverlay(state, msg.chat, { requestState: "PendingRequest" })
        await persistOverlays()
      }
    } else {
      state.chats.set(msg.chat, {
        ...existingChat,
        unread: msg.out ? existingChat.unread : existingChat.unread + 1,
        lastMessage: msg,
      })
    }
    state.point += 1
    emit({
      kind: "message",
      update: {
        point: state.point,
        message: msg,
        kind,
        isPendingRequest: chatAccess(state.chatOverlays.get(msg.chat), existingChat?.kind, existingChat).requestState === "PendingRequest" || isPendingRequest,
      },
    })
    return
  }
  if (wireChat !== "") emit({ kind: "changed", chat: wireChat })
}

async function mutateLoopbackMessage(
  ctx: LoopbackCtx,
  chat: string,
  message: number,
  feature: string,
  path: string,
  extraBody: Record<string, unknown>,
  fallback: (target: SignalMessage) => SignalMessage,
  signal: AbortSignal,
): Promise<SignalMessage> {
  const { state, bridgeJson, emit } = ctx
  const wire = normalizeWireChatId(chat)
  await requireComposableLoopbackChat(ctx, wire, signal, feature.toLowerCase())
  const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
  const bridgeMessage = toBridgeMessageId(message, state)
  const body = await callBridgeOrUnsupported(feature, () =>
    bridgeJson("POST", path, { chatId: bridgeChat, message: bridgeMessage, ...extraBody }, signal),
  )
  const decoded = decodeBridgeMessage(body.message, wire, state)
  const rows = state.messages.get(wire) ?? []
  const target = rows.find((m) => m.id === message)
  const updated = decoded ?? (target !== undefined ? fallback(target) : undefined)
  if (updated === undefined) throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
  state.messages.set(wire, rows.map((m) => (m.id === message ? updated : m)))
  emit({ kind: "changed", chat: wire })
  return updated
}

function toStagedAttachmentData(staged: StagedLoopbackAttachment) {
  return {
    id: staged.id,
    mime: staged.mime,
    base64: staged.base64,
    ...(staged.fileName === undefined ? {} : { fileName: staged.fileName }),
    ...(staged.voiceNote === true ? { voiceNote: true } : {}),
    ...(staged.caption === undefined ? {} : { caption: staged.caption }),
  }
}

function serializeStagedAttachments(attachments: readonly StagedLoopbackAttachment[]): readonly Record<string, unknown>[] {
  return attachments.map((att) => ({
    contentType: att.mime,
    ...(att.fileName === undefined ? {} : { fileName: att.fileName }),
    ...(att.voiceNote === true ? { voiceNote: true } : {}),
    ...(att.caption === undefined ? {} : { caption: att.caption }),
    dataBase64: att.base64,
  }))
}

async function sendLoopbackPayload(
  ctx: LoopbackCtx,
  chat: string,
  text: string,
  attachmentIds: readonly string[],
  signal: AbortSignal,
  observeReceipt?: (messageId: number) => void,
  extra?: { readonly forwarded?: boolean },
): Promise<SignalMessage> {
  const { state, timeoutMs, bridgeJson, emit } = ctx
  const mediaTimeout = Math.max(timeoutMs, MEDIA_TIMEOUT_MS)
  const wire = normalizeWireChatId(chat)
  await requireComposableLoopbackChat(ctx, wire, signal, extra?.forwarded === true ? "forwarding" : "sending")
  const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
  let body: Record<string, unknown>
  let consumedAttachments: StagedLoopbackAttachment[] = []
  if (attachmentIds.length > 0) {
    const resolved = resolveStagedAttachments(state, attachmentIds)
    body = await bridgeJson(
      "POST",
      "/send-media",
      { chatId: bridgeChat, text, attachments: serializeStagedAttachments(resolved) },
      signal,
      mediaTimeout,
    )
    consumedAttachments = resolved
  } else {
    if (text.trim() === "") {
      throw new SignalWireError(400, "INVALID_ARGUMENT", "Enter a message or attach a file.")
    }
    body = await bridgeJson("POST", "/send", { chatId: bridgeChat, text }, signal)
  }
  const decoded = decodeBridgeMessage(body.message, wire, state)
  if (readBool(body, "sent") !== true || decoded === undefined) {
    throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge send response is incomplete.")
  }
  const msg: SignalMessage = extra?.forwarded === true ? { ...decoded, forwarded: true } : decoded
  for (const att of consumedAttachments) state.stagedAttachments.delete(att.id)
  observeReceipt?.(msg.id)
  state.messages.set(wire, [msg, ...(state.messages.get(wire) ?? [])].slice(0, MAX_CACHED_MESSAGES_PER_CHAT))
  const current = state.chats.get(wire)
  if (current !== undefined) state.chats.set(wire, { ...current, lastMessage: msg })
  emit({ kind: "changed", chat: wire })
  return msg
}

function loopbackMessageMethods(
  ctx: LoopbackCtx,
  media: Pick<SignalUserApi, "uploadAttachment" | "getAttachment">,
): Pick<
  SignalUserApi,
  | "history" | "search" | "send" | "reply" | "forward" | "react" | "edit" | "remove" | "markRead" | "sendTyping"
> {
  const { state, timeoutMs, bridgeJson, emit, persistOverlays } = ctx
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
      const pageRows = decoded.map((m) => (deleted?.has(m.id) === true ? { ...m, deletedForMe: true } : m))
      const cached = cursor.trim() === ""
        ? pageRows.slice(0, MAX_CACHED_MESSAGES_PER_CHAT)
        : mergeCachedMessages(state.messages.get(wire) ?? [], pageRows)
      state.messages.set(wire, cached)
      const visible = pageRows.filter((m) => m.deletedForMe !== true)
      const oldestTs = visible.length >= clamped ? visible[visible.length - 1]?.timestamp : undefined
      return {
        messages: visible,
        cursor: oldestTs !== undefined && oldestTs > 0 ? String(oldestTs) : "",
        unread: state.chats.get(wire)?.unread ?? 0,
        readUpTo: visible[0]?.id ?? 0,
      }
    },
    async search(text, chat, cursor, limit, signal) {
      const trimmed = text.trim()
      if (trimmed === "") return { messages: [], chats: [], cursor: "" }
      const clamped = Math.min(100, Math.max(1, Math.trunc(limit)))
      const filterWire = chat.trim() !== "" ? normalizeWireChatId(chat) : ""
      const fetchLimit = filterWire !== "" ? 100 : Math.min(100, clamped * 2)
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
            ...chatAccess(state.chatOverlays.get(wireChat)),
            disappearingSeconds: 0,
            isMember: true,
            isAdmin: false,
            adminOnly: false,
            lastMessage: msg,
          })
        }
      }
      const page = paginateSlice(messages, cursor, clamped)
      return { messages: page.items, chats: [...chatMap.values()], cursor: page.cursor }
    },
    send: (chat, text, _key, attachmentIds, signal, observeReceipt) =>
      sendLoopbackPayload(ctx, chat, text, attachmentIds, signal, observeReceipt),
    async reply(chat, replyTo, text, _key, attachmentIds, signal, observeReceipt) {
      const wire = normalizeWireChatId(chat)
      await requireComposableLoopbackChat(ctx, wire, signal, "replying")
      const resolvedAttachments = attachmentIds.length > 0 ? resolveStagedAttachments(state, attachmentIds) : []
      if (text.trim() === "" && resolvedAttachments.length === 0) {
        throw new SignalWireError(400, "INVALID_ARGUMENT", "Enter a reply or attach a file.")
      }
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const bridgeReplyTo = toBridgeMessageId(replyTo, state)
      const body = await callBridgeOrUnsupported("Quoted replies", () =>
        bridgeJson(
          "POST",
          "/reply",
          {
            chatId: bridgeChat,
            replyTo: bridgeReplyTo,
            text,
            ...(resolvedAttachments.length > 0 ? { attachments: serializeStagedAttachments(resolvedAttachments) } : {}),
          },
          signal,
          resolvedAttachments.length > 0 ? mediaTimeout : undefined,
        ),
      )
      const msg = decodeBridgeMessage(body.message, wire, state)
      if (msg === undefined) throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge reply response is incomplete.")
      for (const att of resolvedAttachments) state.stagedAttachments.delete(att.id)
      observeReceipt?.(msg.id)
      state.messages.set(wire, [msg, ...(state.messages.get(wire) ?? [])].slice(0, MAX_CACHED_MESSAGES_PER_CHAT))
      const current = state.chats.get(wire)
      if (current !== undefined) state.chats.set(wire, { ...current, lastMessage: msg })
      emit({ kind: "changed", chat: wire })
      return msg
    },
    async forward(fromChat, toChat, message, signal) {
      const fromWire = normalizeWireChatId(fromChat)
      const toWire = normalizeWireChatId(toChat)
      await requireComposableLoopbackChat(ctx, toWire, signal, "forwarding")
      const rows = state.messages.get(fromWire) ?? []
      const source = rows.find((m) => m.id === message)
      if (source === undefined || source.deletedForMe === true || source.deletedForEveryone === true) {
        throw new SignalWireError(404, "MESSAGE_NOT_FOUND", "Message not found.")
      }
      const stagedIds: string[] = []
      if (source.attachments !== undefined && source.attachments.length > 0) {
        for (const att of source.attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
          const downloaded = await media.getAttachment(att.id, signal)
          const staged = await media.uploadAttachment(
            downloaded.mime,
            downloaded.base64,
            downloaded.fileName ?? att.fileName,
            {
              ...(downloaded.voiceNote === true || att.voiceNote === true ? { voiceNote: true } : {}),
              ...(downloaded.caption !== undefined ? { caption: downloaded.caption } : att.caption !== undefined ? { caption: att.caption } : {}),
            },
            signal,
          )
          stagedIds.push(staged.id)
        }
      }
      return sendLoopbackPayload(ctx, toChat, source.text, stagedIds, signal, undefined, { forwarded: true })
    },
    async react(chat, message, emoji, signal) {
      return mutateLoopbackMessage(ctx, chat, message, "Message reactions", "/react", { emoji }, (target) => {
        const cleared = target.reactions.filter((r) => !r.chosen && r.emoji !== emoji)
        return {
          ...target,
          reactions: emoji === "" ? target.reactions.filter((r) => !r.chosen) : [...cleared, { emoji, count: 1, chosen: true }],
        }
      }, signal)
    },
    async edit(chat, message, text, signal) {
      return mutateLoopbackMessage(ctx, chat, message, "Message editing", "/edit", { text }, (target) => ({
        ...target,
        text,
        editCount: (target.editCount ?? 0) + 1,
        editedAt: Date.now(),
      }), signal)
    },
    async remove(chat, message, forEveryone, signal) {
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const bridgeMessage = toBridgeMessageId(message, state)
      const rows = state.messages.get(wire) ?? []
      if (forEveryone) {
        await requireComposableLoopbackChat(ctx, wire, signal, "deleting for everyone")
        await callBridgeOrUnsupported("Delete for everyone", () =>
          bridgeJson("POST", "/delete", { chatId: bridgeChat, message: bridgeMessage, forEveryone: true }, signal),
        )
        state.messages.set(wire, rows.map((m) => (m.id === message ? { ...m, text: "", deletedForEveryone: true } : m)))
      } else {
        try { await bridgeJson("POST", "/delete", { chatId: bridgeChat, message: bridgeMessage, forEveryone: false }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
        const deleted = state.deletedMessageIds.get(wire) ?? new Set<number>()
        deleted.add(message)
        state.deletedMessageIds.set(wire, deleted)
        state.messages.set(wire, rows.map((m) => (m.id === message ? { ...m, deletedForMe: true } : m)))
      }
      emit({ kind: "changed", chat: wire })
    },
    async markRead(chat, upTo, signal) {
      const wire = normalizeWireChatId(chat)
      const before = await lookupLoopbackChat(ctx, wire, signal)
      if (before?.requestState !== "Accepted") return { unread: before?.unread ?? 0, readUpTo: 0 }
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      const bridgeUpTo = toBridgeMessageId(upTo, state)
      if (state.privacy.readReceipts) {
        try { await bridgeJson("POST", "/read", { chatId: bridgeChat, upTo: bridgeUpTo }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
      }
      const prev = state.chatOverlays.get(wire) ?? {}
      const current = state.chats.get(wire)
      const read = current?.unread ?? 0
      state.chatOverlays.set(wire, { ...prev, unreadBaseline: (prev.unreadBaseline ?? 0) + read })
      if (current !== undefined) state.chats.set(wire, { ...current, unread: 0 })
      await persistOverlays()
      emit({ kind: "read", chat: wire })
      return { unread: 0, readUpTo: upTo }
    },
    async sendTyping(chat, typing, signal) {
      if (!state.privacy.typingIndicators) return
      const wire = normalizeWireChatId(chat)
      const bridgeChat = toBridgeChatId(wire, state.bridgeChatIds)
      try { await bridgeJson("POST", "/typing", { chatId: bridgeChat, typing }, signal) } catch (err) { if (!isBridgeNotFound(err)) throw err }
    },
  }
}

function loopbackMediaAndSyncMethods(ctx: LoopbackCtx): Pick<
  SignalUserApi,
  | "uploadAttachment" | "getAttachment" | "catchUp" | "listen"
> {
  const { state, timeoutMs, bridgeJson, emit } = ctx
  const mediaTimeout = Math.max(timeoutMs, MEDIA_TIMEOUT_MS)

  function startEventPollLoop(): void {
    if (state.pollAbort !== undefined) return
    const abort = new AbortController()
    state.pollAbort = abort
    void (async () => {
      let backoffMs = EVENT_POLL_INTERVAL_MS
      while (!abort.signal.aborted && state.listeners.size > 0) {
        try {
          const body = await bridgeJson("GET", `/events?after=${state.lastEventSeq}&limit=50`, undefined, abort.signal)
          backoffMs = EVENT_POLL_INTERVAL_MS
          const events = Array.isArray(body.events) ? body.events : []
          for (const item of events) await handleBridgeEventItem(item, ctx)
        } catch (err) {
          if (abort.signal.aborted) break
          if (err instanceof SignalWireError && err.status === 401) {
            emit({ kind: "revoked" })
            break
          }
          if (isBridgeNotFound(err)) break
          backoffMs = Math.min(10_000, backoffMs * 2)
        }
        await delayWithAbort(backoffMs, abort.signal)
      }
      if (state.pollAbort === abort) state.pollAbort = undefined
    })()
  }

  return {
    uploadAttachment(mime, base64, fileName, options) {
      decodeValidatedBase64(base64, signalMaxAttachmentBytes)
      const now = Date.now()
      pruneStagedAttachments(state, now)
      const id = `att_${randomBytes(16).toString("hex")}`
      const cleanMime = normalizeAttachmentMime(mime)
      const staged: StagedLoopbackAttachment = {
        id,
        mime: cleanMime,
        base64: base64.replace(/\s+/g, ""),
        ...(fileName === undefined || fileName.trim() === "" ? {} : { fileName: fileName.trim() }),
        ...(options?.voiceNote === true ? { voiceNote: true } : {}),
        ...(options?.caption === undefined || options.caption.trim() === "" ? {} : { caption: options.caption.trim() }),
        stagedAt: now,
      }
      state.stagedAttachments.set(id, staged)
      return Promise.resolve(toStagedAttachmentData(staged))
    },
    async getAttachment(id, signal) {
      const staged = state.stagedAttachments.get(id)
      if (staged !== undefined) return toStagedAttachmentData(staged)
      const body = await bridgeJson("GET", `/attachments/${encodeURIComponent(id)}`, undefined, signal, mediaTimeout)
      const dataBase64 = readStr(body, "dataBase64")
      if (dataBase64 === undefined) {
        throw new SignalWireError(502, "BRIDGE_MALFORMED_RESPONSE", "Signal bridge attachment response is incomplete.")
      }
      const attRec = asRecord(body.attachment)
      const mime = normalizeAttachmentMime(readStr(attRec, "contentType") ?? readStr(attRec, "mime"))
      const fileName = readStr(attRec, "fileName")?.trim()
      const voiceNote = readBool(attRec, "voiceNote")
      const caption = readStr(attRec, "caption")?.trim()
      return {
        id: readStr(attRec, "id")?.trim() || id,
        mime,
        base64: dataBase64,
        ...(fileName !== undefined && fileName !== "" ? { fileName } : {}),
        ...(voiceNote === true ? { voiceNote: true } : {}),
        ...(caption !== undefined && caption !== "" ? { caption } : {}),
      }
    },
    catchUp() { return Promise.resolve({ point: state.point }) },
    listen(receive) {
      state.listeners.add(receive)
      startEventPollLoop()
      return Promise.resolve(() => {
        state.listeners.delete(receive)
        if (state.listeners.size === 0) {
          state.pollAbort?.abort()
          state.pollAbort = undefined
        }
      })
    },
  }
}

export function createAndroidLoopbackSignalApi(
  baseUrl: string,
  bearerToken: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  storage?: SignalBackendStorage,
): SignalUserApi {
  const bridgeJson = makeLoopbackBridgeRequester(baseUrl, bearerToken, timeoutMs)
  const state: LoopbackState = {
    privacy: defaultPrivacySettings(),
    lastDeviceName: "Alpha Phone",
    autoAdoptSuppressed: false,
    bridgeDisconnected: false,
    linkedDevices: [],
    chats: new Map(),
    bridgeChatIds: new Map(),
    chatOverlays: new Map(),
    messages: new Map(),
    deletedMessageIds: new Map(),
    stagedAttachments: new Map(),
    safetyNumbers: new Map(),
    bridgeMsgIdToNum: new Map(),
    numToBridgeMsgId: new Map(),
    point: 1,
    lastEventSeq: 0,
    listeners: new Set(),
    overlaysLoaded: false,
  }
  const emit = (update: SignalAccountUpdate) => {
    if (update.kind !== "message") state.point += 1
    for (const listener of state.listeners) listener(update)
  }
  const persistOverlays = async () => {
    await savePersistedState(storage, {
      overlays: Object.fromEntries(state.chatOverlays.entries()),
      privacy: state.privacy,
    }).catch(() => undefined)
  }
  const hydrateOverlays = async () => {
    if (state.overlaysLoaded) return
    const loaded = await loadPersistedState(storage)
    state.overlaysLoaded = true
    if (loaded === undefined) return
    const overlays = asRecord(loaded.overlays)
    for (const [chatId, value] of Object.entries(overlays)) {
      state.chatOverlays.set(chatId, decodeOverlayRecord(value))
    }
    state.privacy = mergePrivacySettings(asRecord(loaded.privacy), state.privacy)
  }
  const ctx: LoopbackCtx = { state, timeoutMs, storage, bridgeJson, emit, persistOverlays, hydrateOverlays }
  const mediaAndSync = loopbackMediaAndSyncMethods(ctx)
  return {
    ...loopbackAccountMethods(ctx),
    ...loopbackChatListMethods(ctx),
    ...loopbackGroupAndSafetyMethods(ctx),
    ...loopbackMessageMethods(ctx, mediaAndSync),
    ...mediaAndSync,
  }
}
