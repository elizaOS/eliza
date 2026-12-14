import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { createAndroidLoopbackSignalApi, createSignalServiceHttpApi } from "../src/account/backends.ts"
import { openSignalAccount } from "../src/account/service.vibe"
import { openSignalAgent } from "../src/account/agent.vibe"
import { signalAccountRoutes } from "../src/account/routes.vibe"
import { SignalWireError } from "../src/account/wire.ts"

const OWNER_UUID = "11111111-2222-3333-4444-555555555555"
const PEER_UUID = "550e8400-e29b-41d4-a716-446655440000"
const OTHER_PEER_UUID = "660e8400-e29b-41d4-a716-446655440000"
const STRANGER_UUID = "770e8400-e29b-41d4-a716-446655440000"
const TEST_TOKEN = "a".repeat(64)

interface MockBridgeServer {
  readonly baseUrl: string
  readonly requests: Array<{ readonly method: string; readonly path: string; readonly query: string; readonly body?: Record<string, unknown> }>
  readonly state: {
    connected: boolean
    linking: boolean
    aci: string | null
    deviceId: number | null
    deviceName: string | null
    disconnectedWipes: number
    failDisconnect: boolean
    failNextSendMediaIncomplete: boolean
    chatUnread: number
    chatListFailure?: "unavailable" | "incomplete" | "missingId" | "unknownState"
    incompleteSafetyNumber?: boolean
    incompleteVerification?: boolean
    safetyState?: "Changed" | "Verified"
    requestState?: "PendingRequest" | "Blocked" | "Accepted"
    events?: Record<string, unknown>[]
    listedStrangers?: boolean
  }
  readonly close: () => Promise<void>
}

function mockSearchPayload(query: string): Record<string, unknown> {
  const params = new URLSearchParams(query)
  const q = params.get("q") ?? ""
  const reqLimit = Math.max(1, Number(params.get("limit") ?? "25"))
  const results = q === "scoped"
    ? [
      {
        chatId: OTHER_PEER_UUID,
        chatTitle: "Bob",
        messageId: "sig-other-1",
        senderId: OTHER_PEER_UUID,
        senderName: "Bob",
        text: "scoped match in Bob",
        timestamp: 1700000008000,
      },
      {
        chatId: PEER_UUID,
        chatTitle: "Alice",
        messageId: "sig-alice-scoped-2",
        senderId: PEER_UUID,
        senderName: "Alice",
        text: "scoped match in Alice",
        timestamp: 1700000007500,
      },
    ]
    : [{
      chatId: PEER_UUID,
      chatTitle: "Alice",
      messageId: "sig-1700000004000-1",
      senderId: PEER_UUID,
      senderName: "Alice",
      text: "First hello",
      timestamp: 1700000004000,
    }]
  return { ok: true, query: q, results: results.slice(0, reqLimit) }
}

function bridgeFillerChats(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
    return { id, type: "direct", title: `Bridge ${index + 1}`, number: "+15550101", aci: id, lastMessage: "See attached", lastMessageAt: 1700000005000, unreadCount: 2 }
  })
}

async function startMockAlphaSignalBridge(largePayloadB64: string, chatCount = 1): Promise<MockBridgeServer> {
  const requests: MockBridgeServer["requests"] = []
  const state: MockBridgeServer["state"] = {
    connected: false,
    linking: false,
    aci: null,
    deviceId: null,
    deviceName: "Alpha Phone",
    disconnectedWipes: 0,
    failDisconnect: false,
    failNextSendMediaIncomplete: false,
    chatUnread: 2,
  }
  let port = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const sendJson = (status: number, payload: Record<string, unknown>) => {
        const body = Buffer.from(JSON.stringify(payload), "utf8")
        res.writeHead(status, { "Content-Type": "application/json", "Content-Length": body.length })
        res.end(body)
      }
      if (req.headers.origin !== undefined) {
        sendJson(403, { ok: false, code: "ORIGIN_FORBIDDEN", error: "Origin header is not allowed" })
        return
      }
      if (req.headers.host !== `127.0.0.1:${port}`) {
        sendJson(403, { ok: false, code: "INVALID_HOST", error: "Invalid Host header" })
        return
      }
      if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
        sendJson(401, { ok: false, code: "UNAUTHORIZED", error: "Valid Bearer token required" })
        return
      }
      const rawText = Buffer.concat(chunks).toString("utf8")
      const parsedBody = rawText.trim() === "" ? undefined : (JSON.parse(rawText) as Record<string, unknown>)
      const rawUrl = req.url ?? "/"
      const qIdx = rawUrl.indexOf("?")
      const path = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
      const query = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : ""
      requests.push({ method: req.method ?? "GET", path, query, ...(parsedBody === undefined ? {} : { body: parsedBody }) })

      if (req.method === "GET" && path === "/status") {
        sendJson(200, {
          ok: true,
          state: state.connected ? "connected" : state.linking ? "linking" : "disconnected",
          connected: state.connected,
          linking: state.linking,
          aci: state.aci,
          pni: state.connected ? "pni-test-1" : null,
          number: state.connected ? "+15550199" : null,
          deviceId: state.deviceId,
          deviceName: state.deviceName,
          provisioningUri: state.linking ? "sgnl://linkdevice?uuid=prov-1&pub_key=pub-1" : null,
          chatCount: state.connected ? 1 : 0,
          unreadCount: state.connected ? 2 : 0,
          websocketConnected: state.connected,
          lastSyncAt: state.connected ? 1700000001000 : null,
          error: null,
        })
        return
      }
      if (req.method === "POST" && path === "/link/start") {
        state.linking = true
        state.deviceName = typeof parsedBody?.deviceName === "string" ? parsedBody.deviceName : "Alpha Phone"
        sendJson(200, {
          ok: true,
          state: "linking",
          provisioningUuid: "prov-1",
          provisioningUri: "sgnl://linkdevice?uuid=prov-1&pub_key=pub-1",
          deviceName: state.deviceName,
          expiresAt: Date.now() + 300_000,
        })
        return
      }
      if (req.method === "GET" && path === "/events" && state.safetyState !== undefined) {
        const after = new URLSearchParams(query).get("after")
        sendJson(200, { events: after === "0" ? [{ seq: 1, type: "safety", chatId: PEER_UUID, state: state.safetyState }] : [] })
        return
      }
      if (req.method === "GET" && path === "/events" && state.events !== undefined) {
        const after = Number(new URLSearchParams(query).get("after") ?? "0")
        sendJson(200, { events: state.events.filter((event) => Number(event.seq) > after) })
        return
      }
      if (req.method === "GET" && path === `/safety-number/${PEER_UUID}` && state.safetyState !== undefined) {
        sendJson(200, { digits60: state.incompleteSafetyNumber ? undefined : "1".repeat(60), state: state.safetyState })
        return
      }
      if (req.method === "POST" && path === `/safety-number/${PEER_UUID}/verify` && state.safetyState !== undefined) {
        if (state.incompleteVerification) {
          sendJson(200, { ok: true })
          return
        }
        state.safetyState = "Verified"
        sendJson(200, { digits60: "1".repeat(60), state: state.safetyState })
        return
      }
      if (req.method === "GET" && path === "/chats") {
        if (state.chatListFailure) {
          if (state.chatListFailure === "unavailable") sendJson(503, { ok: false, code: "LIST_UNAVAILABLE" })
          else if (state.chatListFailure === "missingId") sendJson(200, { chats: [{ requestState: "PendingRequest" }] })
          else if (state.chatListFailure === "unknownState") sendJson(200, { chats: [{ id: PEER_UUID, requestState: "Unknown" }] })
          else sendJson(200, { ok: true })
          return
        }
        sendJson(200, {
          ok: true,
          chats: [...bridgeFillerChats(chatCount - 1), ...(state.listedStrangers ? [{ id: STRANGER_UUID, type: "direct", title: "Stranger", aci: STRANGER_UUID, unreadCount: 1 }] : []), {
            id: PEER_UUID,
            type: "direct",
            title: "Alice",
            number: "+15550101",
            aci: PEER_UUID,
            lastMessage: "See attached",
            lastMessageAt: 1700000005000,
            unreadCount: state.chatUnread,
            safetyState: state.safetyState,
            requestState: state.requestState,
          }],
        })
        return
      }
      if (req.method === "GET" && path === `/chats/${encodeURIComponent(PEER_UUID)}/messages`) {
        sendJson(200, {
          ok: true,
          chatId: PEER_UUID,
          messages: [
            {
              id: "sig-1700000004000-1",
              chatId: PEER_UUID,
              senderId: PEER_UUID,
              senderName: "Alice",
              direction: "inbound",
              text: "First hello",
              timestamp: 1700000004000,
              read: true,
            },
            {
              id: "sig-1700000005000-2",
              chatId: PEER_UUID,
              senderId: PEER_UUID,
              senderName: "Alice",
              direction: "inbound",
              text: "",
              timestamp: 1700000005000,
              read: false,
              attachments: [{
                id: "att_large_payload_1",
                contentType: "application/octet-stream",
                fileName: "archive.bin",
                size: 4 * 1024 * 1024,
                width: 0,
                height: 0,
                caption: null,
                cdnNumber: 3,
                cached: true,
              }],
            },
          ],
        })
        return
      }
      if (req.method === "GET" && path === "/search") {
        sendJson(200, mockSearchPayload(query))
        return
      }
      if (req.method === "POST" && path === "/send") {
        if (parsedBody?.chatId !== PEER_UUID) {
          sendJson(400, { ok: false, code: "INVALID_ARGUMENT", error: "Expected bare UUID chatId" })
          return
        }
        sendJson(200, {
          ok: true,
          sent: true,
          message: {
            id: "out-1700000006000-text",
            chatId: PEER_UUID,
            senderId: OWNER_UUID,
            senderName: "You",
            direction: "outbound",
            text: typeof parsedBody.text === "string" ? parsedBody.text : "",
            timestamp: 1700000006000,
            read: true,
          },
        })
        return
      }
      if (req.method === "POST" && path === "/send-media") {
        if (parsedBody?.chatId !== PEER_UUID) {
          sendJson(400, { ok: false, code: "INVALID_ARGUMENT", error: "Expected bare UUID chatId" })
          return
        }
        if (state.failNextSendMediaIncomplete) {
          state.failNextSendMediaIncomplete = false
          sendJson(200, { ok: true, sent: false })
          return
        }
        const atts = Array.isArray(parsedBody.attachments) ? (parsedBody.attachments as Array<Record<string, unknown>>) : []
        sendJson(200, {
          ok: true,
          sent: true,
          message: {
            id: "out-1700000007000-media",
            chatId: PEER_UUID,
            senderId: OWNER_UUID,
            senderName: "You",
            direction: "outbound",
            text: typeof parsedBody.text === "string" ? parsedBody.text : "",
            timestamp: 1700000007000,
            read: true,
            attachments: atts.map((att, index) => ({
              id: `att_sent_${index + 1}`,
              contentType: typeof att.contentType === "string" ? att.contentType : "application/octet-stream",
              fileName: typeof att.fileName === "string" ? att.fileName : null,
              size: 16,
              width: 0,
              height: 0,
              caption: null,
              cdnNumber: 3,
              cached: true,
            })),
          },
        })
        return
      }
      if (req.method === "GET" && path === "/attachments/att_large_payload_1") {
        sendJson(200, {
          ok: true,
          attachment: {
            id: "att_large_payload_1",
            contentType: "application/octet-stream",
            fileName: "archive.bin",
            size: 4 * 1024 * 1024,
            width: 0,
            height: 0,
            caption: null,
            cdnNumber: 3,
            cached: true,
          },
          dataBase64: largePayloadB64,
        })
        return
      }
      if (req.method === "POST" && path === "/disconnect") {
        if (state.failDisconnect) {
          sendJson(500, { ok: false, code: "INTERNAL_ERROR", error: "Bridge disconnect failed" })
          return
        }
        state.connected = false
        state.linking = false
        state.aci = null
        state.deviceId = null
        state.disconnectedWipes += 1
        sendJson(200, { ok: true, state: "disconnected", wiped: true })
        return
      }
      sendJson(404, { ok: false, code: "NOT_FOUND", error: `Unknown endpoint: ${path}` })
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      port = typeof addr === "object" && addr !== null ? addr.port : 0
      resolve()
    })
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function createRouteCaller(routes: ReturnType<typeof signalAccountRoutes>) {
  return (
    method: string,
    path: string,
    opts: {
      readonly body?: unknown
      readonly query?: ReadonlyArray<readonly [string, string]>
      readonly parameters?: ReadonlyArray<readonly [string, string]>
    } = {},
  ) => {
    const matched = routes.find((route) => route.method === method && route.path === path)
    assert.ok(matched !== undefined, `Missing route ${method} ${path}`)
    return matched.handler({
      body: opts.body,
      query: new Map(opts.query ?? []),
      parameters: new Map(opts.parameters ?? []),
      headers: new Map<string, string>(),
      signal: new AbortController().signal,
    })
  }
}

async function openLoopbackHarness(baseUrl: string, sessionFile: string) {
  const api = createAndroidLoopbackSignalApi(baseUrl, TEST_TOKEN, 10_000)
  const account = await Effect.runPromise(openSignalAccount({
    api,
    sessionFile,
    publish: () => undefined,
    notices: undefined,
  }))
  const agent = await Effect.runPromise(openSignalAgent(account, () => undefined, {
    show: () => Promise.resolve(),
    withdraw: () => Promise.resolve(),
  }))
  return { api, account, callRoute: createRouteCaller(signalAccountRoutes(account, agent)) }
}

it('keeps a locally created loopback chat visible when the bridge list is full (spec/signal/chats.md, "Story: Browse, filter, search and manage my Signal chats and message requests")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"), 30)
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-local-chat-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"
    const { api, callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "local-chat-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")
    const localChat = await api.createChat("aci:77777777-8888-4999-8111-222222222222", "Local Loopback Chat", new AbortController().signal)
    assert.strictEqual(localChat.chat, "aci:77777777-8888-4999-8111-222222222222")
    const chatsReply = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual(chatsReply.status, 200)
    const chatsBody = chatsReply.body as { chats: Array<{ chat: string; title: string }> }
    assert.strictEqual(chatsBody.chats.length, 25)
    assert.ok(chatsBody.chats.some((chat) => chat.chat === localChat.chat))
    let newestLocalChat = localChat
    for (let i = 2; i <= 26; i++) {
      const uuid = "77777777-8888-4999-8111-" + String(i).padStart(12, "0")
      newestLocalChat = await api.createChat(
        "aci:" + uuid,
        "Local Loopback Chat " + i,
        new AbortController().signal,
      )
    }
    const fullChatsReply = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual(fullChatsReply.status, 200)
    const fullChatsBody = fullChatsReply.body as { chats: Array<{ chat: string; title: string }> }
    assert.strictEqual(fullChatsBody.chats.length, 25)
    assert.ok(fullChatsBody.chats.some((chat) => chat.chat === newestLocalChat.chat))
    assert.ok(!fullChatsBody.chats.some((chat) => chat.chat === localChat.chat))
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter honors safety events before chat loading and fresh restrictions after approval (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge("")
  const dir = mkdtempSync(join(tmpdir(), "eliza-signal-rotation-"))
  const open = () => createAndroidLoopbackSignalApi(bridge.baseUrl, TEST_TOKEN, 10_000, { stateFile: join(dir, "state.json") })
  let api = open()
  const signal = new AbortController().signal
  const chat = `aci:${PEER_UUID}`
  const refresh = () => api.chats({ filter: "all", query: "", cursor: "", limit: 10 }, signal)
  const outcome = (attempt: Promise<unknown>) => attempt.then(
    () => "allowed",
    (error: unknown) => {
      if (error instanceof SignalWireError) return error.code
      throw error
    },
  )
  const send = (text: string) => outcome(api.send(chat, text, text, [], signal))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.safetyState = "Changed"
    await api.restore("", signal)
    const changed = Promise.withResolvers<void>()
    const stop = await api.listen((event) => {
      if (event.kind === "safety" && event.chat === chat && event.state === "Changed") changed.resolve()
    })
    await changed.promise
    stop()
    const cold = await send("cold")
    await api.close()
    api = open()
    await api.restore("", signal)
    const restored = await send("restored")
    await api.verifySafetyNumber(chat, signal)
    bridge.state.safetyState = "Changed"
    const rotated = await refresh()
    const staleVerification = await send("stale verification")
    await api.verifySafetyNumber(chat, signal)
    bridge.state.safetyState = "Changed"
    bridge.state.incompleteSafetyNumber = true
    const missingDigits = await outcome(api.safetyNumber(chat, signal))
    const blockedAfterMissingDigits = await send("unreadable safety number")
    bridge.state.incompleteSafetyNumber = false
    await api.verifySafetyNumber(chat, signal)
    bridge.state.safetyState = "Changed"
    await api.safetyNumber(chat, signal)
    const changedNumber = await send("changed number")
    bridge.state.incompleteVerification = true
    const incomplete = await outcome(api.verifySafetyNumber(chat, signal))
    const unconfirmed = await send("unconfirmed")
    bridge.state.incompleteVerification = false
    await api.verifySafetyNumber(chat, signal)
    await api.close()
    api = open()
    await api.restore("", signal)
    bridge.state.requestState = "PendingRequest"
    bridge.state.chatListFailure = "unavailable"
    const unavailable = await outcome(api.chat(chat, signal))
    const unavailableCreation = await outcome(api.createChat(chat, "Alice", signal))
    const unavailableSend = await send("unavailable")
    bridge.state.chatListFailure = "incomplete"
    const incompleteList = await send("incomplete chat list")
    bridge.state.chatListFailure = "missingId"
    const missingId = await send("missing chat id")
    bridge.state.chatListFailure = "unknownState"
    const unknownState = await send("unknown chat access")
    delete bridge.state.chatListFailure
    const incoming = await api.createChat(chat, "Alice", signal)
    const pending = await refresh()
    const request = await send("pending")
    const unread = await api.markRead(chat, 1, signal)
    bridge.state.requestState = "Accepted"
    await refresh()
    const awaitingOwner = await send("awaiting owner")
    await api.respondRequest(chat, "accept", signal)
    const accepted = await send("approved")
    bridge.state.requestState = "Blocked"
    await refresh()
    const blocked = await send("blocked")
    assert.deepStrictEqual({
      cold, restored, safety: rotated.chats[0]?.safetyState, staleVerification, changedNumber, requests: pending.requests,
      missingDigits, blockedAfterMissingDigits, incompleteList, missingId, unknownState,
      incomplete, unconfirmed, unavailable, unavailableCreation, unavailableSend, incoming: incoming.requestState,
      request, awaitingOwner, accepted, blocked, readUpTo: unread.readUpTo,
      receipts: bridge.requests.filter((r) => r.path === "/read").length,
      sent: bridge.requests.filter((r) => r.path === "/send").map((r) => r.body?.text),
    }, {
      cold: "SAFETY_NUMBER_CHANGED", restored: "SAFETY_NUMBER_CHANGED", safety: "Changed", staleVerification: "SAFETY_NUMBER_CHANGED", changedNumber: "SAFETY_NUMBER_CHANGED", requests: 1,
      incomplete: "SAFETY_VERIFY_FAILED", unconfirmed: "SAFETY_NUMBER_CHANGED",
      missingDigits: "BRIDGE_MALFORMED_RESPONSE", blockedAfterMissingDigits: "SAFETY_NUMBER_CHANGED", incompleteList: "BRIDGE_MALFORMED_RESPONSE",
      missingId: "BRIDGE_MALFORMED_RESPONSE", unknownState: "BRIDGE_MALFORMED_RESPONSE",
      unavailable: "LIST_UNAVAILABLE", unavailableCreation: "LIST_UNAVAILABLE", unavailableSend: "LIST_UNAVAILABLE",
      incoming: "PendingRequest", request: "REQUEST_NOT_ACCEPTED", awaitingOwner: "REQUEST_NOT_ACCEPTED",
      accepted: "allowed", blocked: "REQUEST_NOT_ACCEPTED", readUpTo: 0, receipts: 0,
      sent: ["approved"],
    })
  } finally {
    await api.close()
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter holds a first inbound message from an unknown sender as a message request across restarts, but not one the owner sent from another device (spec/signal/chats.md, "Story: Browse, filter, search and manage my Signal chats and message requests")', async () => {
  const bridge = await startMockAlphaSignalBridge("")
  const dir = mkdtempSync(join(tmpdir(), "eliza-signal-request-"))
  const open = () => createAndroidLoopbackSignalApi(bridge.baseUrl, TEST_TOKEN, 10_000, { stateFile: join(dir, "state.json") })
  let api = open()
  const signal = new AbortController().signal
  const stranger = `aci:${STRANGER_UUID}`
  const peer = `aci:${PEER_UUID}`
  const message = (seq: number, chatId: string, direction: "inbound" | "outbound") => ({
    seq,
    type: "message",
    chatId,
    message: { id: `sig-${seq}`, chatId, senderId: direction === "inbound" ? chatId : OWNER_UUID, direction, text: `event ${seq}`, timestamp: 1700000010000 + seq },
  })
  const outcome = (attempt: Promise<unknown>) => attempt.then(
    () => "allowed",
    (error: unknown) => {
      if (error instanceof SignalWireError) return error.code
      throw error
    },
  )
  const requestOf = async (chat: string) => (await api.chat(chat, signal))?.requestState
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.events = [message(1, PEER_UUID, "outbound"), message(2, STRANGER_UUID, "inbound")]
    await api.restore("", signal)
    const seen: Array<{ chat: string; pending: boolean }> = []
    const both = Promise.withResolvers<void>()
    const stop = await api.listen((event) => {
      if (event.kind !== "message") return
      seen.push({ chat: event.update.message.chat, pending: event.update.isPendingRequest })
      if (seen.length === 2) both.resolve()
    })
    await both.promise
    stop()
    const ownSend = await outcome(api.send(peer, "from this device", "own", [], signal))
    bridge.state.listedStrangers = true
    await api.close()
    api = open()
    await api.restore("", signal)
    const restarted = await requestOf(stranger)
    const strangerSend = await outcome(api.send(stranger, "hi", "stranger", [], signal))
    await api.respondRequest(stranger, "accept", signal)
    const accepted = await requestOf(stranger)
    assert.deepStrictEqual({ seen, ownSend, peer: await requestOf(peer), restarted, strangerSend, accepted }, {
      seen: [{ chat: peer, pending: false }, { chat: stranger, pending: true }],
      ownSend: "allowed", peer: "Accepted", restarted: "PendingRequest",
      strangerSend: "REQUEST_NOT_ACCEPTED", accepted: "Accepted",
    })
  } finally {
    await api.close()
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter keeps the owner\'s accept or unblock over a stale bridge chat list across refreshes and restarts (spec/signal/chats.md, "Story: Browse, filter, search and manage my Signal chats and message requests")', async () => {
  const bridge = await startMockAlphaSignalBridge("")
  const dir = mkdtempSync(join(tmpdir(), "eliza-signal-decision-"))
  const open = () => createAndroidLoopbackSignalApi(bridge.baseUrl, TEST_TOKEN, 10_000, { stateFile: join(dir, "state.json") })
  let api = open()
  const signal = new AbortController().signal
  const chat = `aci:${PEER_UUID}`
  const access = async () => {
    await api.chats({ filter: "all", query: "", cursor: "", limit: 10 }, signal)
    const listed = await api.chat(chat, signal)
    const sent = await api.send(chat, "hello", "hello", [], signal).then(
      () => "allowed",
      (error: unknown) => {
        if (error instanceof SignalWireError) return error.code
        throw error
      },
    )
    return { requestState: listed?.requestState, sent }
  }
  const restart = async () => {
    await api.close()
    api = open()
    await api.restore("", signal)
  }
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    await api.restore("", signal)
    bridge.state.requestState = "PendingRequest"
    const pending = await access()
    await api.respondRequest(chat, "accept", signal)
    const accepted = await access()
    await restart()
    const acceptedAfterRestart = await access()
    bridge.state.requestState = "Blocked"
    const blocked = await access()
    await api.blockChat?.(chat, false, signal)
    const unblocked = await access()
    await restart()
    const unblockedAfterRestart = await access()
    assert.deepStrictEqual({ pending, accepted, acceptedAfterRestart, blocked, unblocked, unblockedAfterRestart }, {
      pending: { requestState: "PendingRequest", sent: "REQUEST_NOT_ACCEPTED" },
      accepted: { requestState: "Accepted", sent: "allowed" },
      acceptedAfterRestart: { requestState: "Accepted", sent: "allowed" },
      blocked: { requestState: "Blocked", sent: "REQUEST_NOT_ACCEPTED" },
      unblocked: { requestState: "Accepted", sent: "allowed" },
      unblockedAfterRestart: { requestState: "Accepted", sent: "allowed" },
    })
  } finally {
    await api.close()
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter a refused reaction, edit or delete-for-everyone must not apply locally (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const originalFetch = globalThis.fetch
  let status = 200
  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify(status === 200 ? {} : { code: "REFUSED" }), {
    status,
    headers: { "content-type": "application/json" },
  }))
  try {
    const api = createSignalServiceHttpApi("http://127.0.0.1:1")
    const signal = new AbortController().signal
    const chat = await api.createChat("note:self", undefined, signal)
    const sent = await api.send(chat.chat, "keep me", "key-1", [], signal)
    status = 403
    const attempts = [
      () => api.react(chat.chat, sent.id, "👍", signal),
      () => api.edit(chat.chat, sent.id, "changed", signal),
      () => api.remove(chat.chat, sent.id, true, signal),
    ]
    for (const attempt of attempts) {
      const error = await attempt().then(() => undefined, (cause: unknown) => cause)
      assert.ok(error instanceof SignalWireError)
      assert.strictEqual(error.status, 403)
      assert.strictEqual(error.code, "REFUSED")
    }
    const page = await api.history(chat.chat, "", 10, signal)
    assert.strictEqual(page.messages.length, 1)
    assert.strictEqual(page.messages[0]?.text, "keep me")
    assert.strictEqual(page.messages[0]?.editCount ?? 0, 0)
    assert.deepStrictEqual(page.messages[0]?.reactions, [])
    assert.notStrictEqual(page.messages[0]?.deletedForEveryone, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

it('Android loopback Signal bridge adapter routes link, status auto-restore, bidirectional UUIDs, caption-less media, large attachments, and disconnect with Bearer auth (spec/signal/index.md, "The loopback Signal bridge admits only authenticated local requests")', async () => {
  const fourMiB = randomBytes(4 * 1024 * 1024)
  const largePayloadB64 = fourMiB.toString("base64")
  const bridge = await startMockAlphaSignalBridge(largePayloadB64)
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-loopback-"))
  const sessionFile = join(tempDir, "account-session.json")
  try {
    const { callRoute } = await openLoopbackHarness(bridge.baseUrl, sessionFile)

    const startQrReply = await callRoute("POST", "/api/signal/account/sign-in/qr", { body: { deviceName: "Alpha Pixel" } })
    assert.strictEqual(startQrReply.status, 200)
    const qrStatus = startQrReply.body as { auth: { stage: string }; qrUri?: string }
    assert.strictEqual(qrStatus.auth.stage, "LinkSecondaryQr")
    assert.strictEqual(qrStatus.qrUri, "sgnl://linkdevice?uuid=prov-1&pub_key=pub-1")

    const pendingStatusReply = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((pendingStatusReply.body as { auth: { stage: string } }).auth.stage, "LinkSecondaryQr")

    bridge.state.linking = false
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const linkedStatusReply = await callRoute("GET", "/api/signal/account/status")
    const linkedBody = linkedStatusReply.body as { auth: { stage: string; mode: string; deviceId: number }; profile?: { aci: string; phone?: string } }
    assert.strictEqual(linkedBody.auth.stage, "Authenticated")
    assert.strictEqual(linkedBody.auth.mode, "LinkedDevice")
    assert.strictEqual(linkedBody.auth.deviceId, 2)
    assert.strictEqual(linkedBody.profile?.aci, `aci:${OWNER_UUID}`)
    assert.strictEqual(linkedBody.profile?.phone, "+15550199")

    const chatsReply = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual(chatsReply.status, 200)
    const chatsBody = chatsReply.body as { chats: Array<{ chat: string; title: string; unread: number; lastMessage?: { text: string } }> }
    assert.strictEqual(chatsBody.chats.length, 1)
    assert.strictEqual(chatsBody.chats[0]?.chat, `aci:${PEER_UUID}`)
    assert.strictEqual(chatsBody.chats[0]?.unread, 2)
    assert.strictEqual(chatsBody.chats[0]?.lastMessage?.text, "See attached")

    const historyReply = await callRoute("GET", "/api/signal/account/history", { query: [["chat", `aci:${PEER_UUID}`], ["limit", "25"]] })
    assert.strictEqual(historyReply.status, 200)
    const historyBody = historyReply.body as { messages: Array<{ id: number; chat: string; out: boolean; text: string; attachments?: Array<{ id: string; mime: string }> }> }
    assert.strictEqual(historyBody.messages.length, 2)
    assert.ok(Number.isInteger(historyBody.messages[0]?.id) && (historyBody.messages[0]?.id ?? 0) > 0)
    assert.strictEqual(historyBody.messages[0]?.chat, `aci:${PEER_UUID}`)
    assert.strictEqual(historyBody.messages[0]?.out, false)
    assert.strictEqual(historyBody.messages[0]?.attachments?.[0]?.mime, "application/octet-stream")

    const searchReply = await callRoute("GET", "/api/signal/account/search", { query: [["query", "hello"], ["limit", "10"]] })
    assert.strictEqual(searchReply.status, 200)
    const searchBody = searchReply.body as { messages: Array<{ chat: string; text: string }>; chats: Array<{ chat: string }> }
    assert.strictEqual(searchBody.messages.length, 1)
    assert.strictEqual(searchBody.messages[0]?.chat, `aci:${PEER_UUID}`)
    assert.strictEqual(searchBody.chats[0]?.chat, `aci:${PEER_UUID}`)

    const emptySendReply = await callRoute("POST", "/api/signal/account/send", { body: { chat: `aci:${PEER_UUID}`, text: "   " } })
    assert.strictEqual(emptySendReply.status, 400)

    const textSendReply = await callRoute("POST", "/api/signal/account/send", { body: { chat: `aci:${PEER_UUID}`, text: "Ping over libsignal" } })
    assert.strictEqual(textSendReply.status, 200)
    const textSendBody = textSendReply.body as { outcome: string; message?: { chat: string; out: boolean; text: string } }
    assert.strictEqual(textSendBody.outcome, "delivered")
    assert.strictEqual(textSendBody.message?.chat, `aci:${PEER_UUID}`)
    assert.strictEqual(textSendBody.message?.out, true)
    assert.strictEqual(textSendBody.message?.text, "Ping over libsignal")

    const uploadReply = await callRoute("POST", "/api/signal/account/attachments", {
      body: {
        mime: "application/octet-stream",
        base64: Buffer.from("binary-attachment-bytes").toString("base64"),
        fileName: "payload.bin",
      },
    })
    assert.strictEqual(uploadReply.status, 200)
    const uploaded = uploadReply.body as { id: string; mime: string }
    assert.strictEqual(uploaded.mime, "application/octet-stream")

    const captionlessMediaReply = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID}`, text: "", attachmentIds: [uploaded.id] },
    })
    assert.strictEqual(captionlessMediaReply.status, 200)
    const mediaBody = captionlessMediaReply.body as { outcome: string; message?: { text: string; attachments?: Array<{ mime: string }> } }
    assert.strictEqual(mediaBody.outcome, "delivered")
    assert.strictEqual(mediaBody.message?.text, "")
    assert.strictEqual(mediaBody.message?.attachments?.[0]?.mime, "application/octet-stream")

    const largeAttReply = await callRoute("GET", "/api/signal/account/attachments/{id}", {
      parameters: [["id", "att_large_payload_1"]],
    })
    assert.strictEqual(largeAttReply.status, 200)
    const largeAttBody = largeAttReply.body as { id: string; mime: string; base64: string; fileName?: string }
    assert.strictEqual(largeAttBody.id, "att_large_payload_1")
    assert.strictEqual(largeAttBody.mime, "application/octet-stream")
    assert.strictEqual(largeAttBody.fileName, "archive.bin")
    assert.strictEqual(largeAttBody.base64.length, largePayloadB64.length)

    const coldSessionFile = join(tempDir, "fresh-cold-session.json")
    const coldApi = createAndroidLoopbackSignalApi(bridge.baseUrl, TEST_TOKEN, 10_000)
    const coldAccount = await Effect.runPromise(openSignalAccount({
      api: coldApi,
      sessionFile: coldSessionFile,
      publish: () => undefined,
      notices: undefined,
    }))
    await Effect.runPromise(coldAccount.restore())
    const coldStatus = await Effect.runPromise(coldAccount.status())
    assert.strictEqual(coldStatus.auth.stage, "Authenticated")
    assert.strictEqual(coldStatus.profile?.aci, `aci:${OWNER_UUID}`)

    const signOutReply = await callRoute("POST", "/api/signal/account/sign-out", { body: {} })
    assert.strictEqual(signOutReply.status, 200)
    assert.strictEqual((signOutReply.body as { auth: { stage: string } }).auth.stage, "SignedOut")
    assert.strictEqual(bridge.state.disconnectedWipes, 1)

    assert.strictEqual(bridge.requests.some((r) => r.path.startsWith("/v1/") || r.path.startsWith("/v2/")), false)
    assert.strictEqual(bridge.requests.some((r) => r.method === "POST" && r.path === "/send-media"), true)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter delete for me survives the next history refresh and search (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-delete-for-me-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"
    const { callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "delete-for-me-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")
    const chat = "aci:" + PEER_UUID
    const firstHistoryReply = await callRoute("GET", "/api/signal/account/history", {
      query: [["chat", chat], ["limit", "25"]],
    })
    assert.strictEqual(firstHistoryReply.status, 200)
    const firstHistory = firstHistoryReply.body as { messages: Array<{ id: number; text: string }> }
    assert.strictEqual(firstHistory.messages.length, 2)
    const deletedId = firstHistory.messages.find((message) => message.text === "First hello")?.id
    assert.ok(deletedId !== undefined)
    const deleteReply = await callRoute("POST", "/api/signal/account/delete", {
      body: { chat, message: deletedId, forEveryone: false },
    })
    assert.strictEqual(deleteReply.status, 200)
    const secondHistoryReply = await callRoute("GET", "/api/signal/account/history", {
      query: [["chat", chat], ["limit", "25"]],
    })
    assert.strictEqual(secondHistoryReply.status, 200)
    const secondHistory = secondHistoryReply.body as { messages: Array<{ id: number; text: string }> }
    assert.strictEqual(secondHistory.messages.length, 1)
    assert.strictEqual(secondHistory.messages.some((message) => message.id === deletedId), false)
    const searchReply = await callRoute("GET", "/api/signal/account/search", {
      query: [["query", "hello"], ["chat", chat], ["limit", "25"]],
    })
    assert.strictEqual(searchReply.status, 200)
    const searchBody = searchReply.body as { messages: Array<{ chat: string; text: string }> }
    assert.strictEqual(searchBody.messages.length, 0)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter keeps account SignedOut after forget or failed disconnect until explicit link restarts (spec/signal/account.md, "Restoring on restart, revocation and sign-out maintain session durability and wipe secrets cleanly")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-forget-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const { account, callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "forget-session.json"))

    const initialStatus = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((initialStatus.body as { auth: { stage: string } }).auth.stage, "Authenticated")

    bridge.state.failDisconnect = true
    const signOutReply = await callRoute("POST", "/api/signal/account/sign-out", { body: {} })
    assert.strictEqual(signOutReply.status, 200)
    assert.strictEqual((signOutReply.body as { auth: { stage: string } }).auth.stage, "SignedOut")
    assert.strictEqual(bridge.state.connected, true)

    const afterFailedDisconnectStatus = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((afterFailedDisconnectStatus.body as { auth: { stage: string } }).auth.stage, "SignedOut")
    await Effect.runPromise(account.restore())
    assert.strictEqual((await Effect.runPromise(account.status())).auth.stage, "SignedOut")

    bridge.state.failDisconnect = false
    const forgetApi = createAndroidLoopbackSignalApi(bridge.baseUrl, TEST_TOKEN, 10_000)
    const forgetAccount = await Effect.runPromise(openSignalAccount({
      api: forgetApi,
      sessionFile: join(tempDir, "forget-direct.json"),
      publish: () => undefined,
      notices: undefined,
    }))
    await forgetApi.forget()
    assert.strictEqual(bridge.state.connected, false)
    assert.strictEqual(bridge.state.disconnectedWipes, 1)

    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    await Effect.runPromise(forgetAccount.restore())
    assert.strictEqual((await Effect.runPromise(forgetAccount.status())).auth.stage, "SignedOut")

    const relinkQr = await callRoute("POST", "/api/signal/account/sign-in/qr", { body: { deviceName: "Alpha Pixel" } })
    assert.strictEqual(relinkQr.status, 200)
    assert.strictEqual((relinkQr.body as { auth: { stage: string } }).auth.stage, "LinkSecondaryNaming")
    const relinkedStatus = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((relinkedStatus.body as { auth: { stage: string } }).auth.stage, "Authenticated")
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter marking a chat read does not pin its unread count at zero when new messages arrive (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-read-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const { callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "read-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")

    const before = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    const beforeBody = before.body as { chats: Array<{ chat: string; unread: number }> }
    assert.strictEqual(beforeBody.chats[0]?.unread, 2)

    const readReply = await callRoute("POST", "/api/signal/account/read", { body: { chat: `aci:${PEER_UUID}`, upTo: 1700000005000 } })
    assert.strictEqual(readReply.status, 200)
    assert.strictEqual((readReply.body as { unread: number }).unread, 0)

    const read = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    const readBody = read.body as { chats: Array<{ chat: string; unread: number }> }
    assert.strictEqual(readBody.chats[0]?.unread, 0)

    bridge.state.chatUnread = 5
    const after = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    const afterBody = after.body as { chats: Array<{ chat: string; unread: number }> }
    assert.strictEqual(afterBody.chats[0]?.unread, 3)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter a bridge count that falls below the baseline after an external read does not hide the next message (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-rebase-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const { callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "rebase-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")

    const before = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual((before.body as { chats: Array<{ unread: number }> }).chats[0]?.unread, 2)

    const readReply = await callRoute("POST", "/api/signal/account/read", { body: { chat: `aci:${PEER_UUID}`, upTo: 1700000005000 } })
    assert.strictEqual(readReply.status, 200)

    bridge.state.chatUnread = 0
    const externalRead = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual((externalRead.body as { chats: Array<{ unread: number }> }).chats[0]?.unread, 0)

    bridge.state.chatUnread = 1
    const after = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual((after.body as { chats: Array<{ unread: number }> }).chats[0]?.unread, 1)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter marking a chat read before its list loads still clears its unread count (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-unlisted-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const { callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "unlisted-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")

    const readReply = await callRoute("POST", "/api/signal/account/read", { body: { chat: `aci:${PEER_UUID}`, upTo: 1700000005000 } })
    assert.strictEqual(readReply.status, 200)
    assert.strictEqual((readReply.body as { unread: number }).unread, 0)

    const afterMark = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual((afterMark.body as { chats: Array<{ unread: number }> }).chats[0]?.unread, 0)

    bridge.state.chatUnread = 3
    const after = await callRoute("GET", "/api/signal/account/chats", { query: [["limit", "25"]] })
    assert.strictEqual((after.body as { chats: Array<{ unread: number }> }).chats[0]?.unread, 1)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter enforces attachment limits, preserves staged media on incomplete send, rejects reply, normalizes uppercase UUIDs, and over-fetches scoped search (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-edge-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"

    const { api, callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "edge-session.json"))
    const ready = await callRoute("GET", "/api/signal/account/status")
    assert.strictEqual((ready.body as { auth: { stage: string } }).auth.stage, "Authenticated")

    const upperSend = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID.toUpperCase()}`, text: "Uppercase ACI" },
    })
    assert.strictEqual(upperSend.status, 200)
    assert.strictEqual((upperSend.body as { message?: { chat: string } }).message?.chat, `aci:${PEER_UUID}`)

    const uploadReply = await callRoute("POST", "/api/signal/account/attachments", {
      body: { mime: "image/png", base64: Buffer.from("png-bytes").toString("base64"), fileName: "shot.png" },
    })
    assert.strictEqual(uploadReply.status, 200)
    const uploaded = uploadReply.body as { id: string }

    const sendMediaCountBefore = bridge.requests.filter((r) => r.path === "/send-media").length
    const tooManyRoute = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID}`, text: "", attachmentIds: ["a1", "a2", "a3", "a4", "a5"] },
    })
    assert.strictEqual(tooManyRoute.status, 400)

    const duplicateRoute = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID}`, text: "", attachmentIds: [uploaded.id, uploaded.id] },
    })
    assert.strictEqual(duplicateRoute.status, 400)

    const directController = new AbortController()
    let dupErrCode = ""
    try {
      await api.send(`aci:${PEER_UUID}`, "", "", [uploaded.id, uploaded.id], directController.signal)
    } catch (err) {
      dupErrCode = (err as { code?: string }).code ?? ""
    }
    assert.strictEqual(dupErrCode, "INVALID_ARGUMENT")

    let limitErrCode = ""
    try {
      await api.send(`aci:${PEER_UUID}`, "", "", ["a1", "a2", "a3", "a4", "a5"], directController.signal)
    } catch (err) {
      limitErrCode = (err as { code?: string }).code ?? ""
    }
    assert.strictEqual(limitErrCode, "INVALID_ARGUMENT")
    assert.strictEqual(bridge.requests.filter((r) => r.path === "/send-media").length, sendMediaCountBefore)

    bridge.state.failNextSendMediaIncomplete = true
    const incompleteSend = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID}`, text: "", attachmentIds: [uploaded.id] },
    })
    assert.strictEqual(incompleteSend.status, 502)
    assert.strictEqual((incompleteSend.body as { error?: { code: string } }).error?.code, "BRIDGE_MALFORMED_RESPONSE")

    const stillStaged = await callRoute("GET", "/api/signal/account/attachments/{id}", {
      parameters: [["id", uploaded.id]],
    })
    assert.strictEqual(stillStaged.status, 200)

    const retrySend = await callRoute("POST", "/api/signal/account/send", {
      body: { chat: `aci:${PEER_UUID}`, text: "", attachmentIds: [uploaded.id] },
    })
    assert.strictEqual(retrySend.status, 200)
    assert.strictEqual((retrySend.body as { outcome: string }).outcome, "delivered")

    const sendCountBeforeReply = bridge.requests.filter((r) => r.path === "/send").length
    const replyRes = await callRoute("POST", "/api/signal/account/reply", {
      body: { chat: `aci:${PEER_UUID}`, replyTo: 42, text: "Quoted text" },
    })
    assert.strictEqual(replyRes.status, 501)
    assert.strictEqual((replyRes.body as { error?: { code: string } }).error?.code, "BRIDGE_UNSUPPORTED")
    assert.strictEqual(bridge.requests.filter((r) => r.path === "/send").length, sendCountBeforeReply)

    const scopedSearch = await callRoute("GET", "/api/signal/account/search", {
      query: [["query", "scoped"], ["chat", `aci:${PEER_UUID}`], ["limit", "1"]],
    })
    assert.strictEqual(scopedSearch.status, 200)
    const scopedBody = scopedSearch.body as { messages: Array<{ chat: string; text: string }> }
    assert.strictEqual(scopedBody.messages.length, 1)
    assert.strictEqual(scopedBody.messages[0]?.chat, `aci:${PEER_UUID}`)
    assert.strictEqual(scopedBody.messages[0]?.text, "scoped match in Alice")
    const scopedReq = bridge.requests.find((r) => r.path === "/search" && r.query.includes("q=scoped"))
    assert.ok(scopedReq !== undefined && scopedReq.query.includes("limit=100"))
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('Android loopback Signal bridge adapter rejects a refused transfer payload instead of fabricating a primary-device session (spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely")', async () => {
  const originalFetch = globalThis.fetch
  const reply = (body: unknown, status: number) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }))
  globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.endsWith("/v1/transfer/session")) return reply({ transferId: "transfer-1" }, 200)
    if (url.endsWith("/confirm")) return reply({}, 200)
    return reply({ code: "TRANSFER_REJECTED" }, 401)
  }
  let transferErr: unknown
  try {
    const api = createSignalServiceHttpApi("https://signal.test")
    const signal = new AbortController().signal
    await api.startTransferSession(signal)
    await api.applyTransfer(signal)
  } catch (err) {
    transferErr = err
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.ok(transferErr instanceof SignalWireError)
  assert.strictEqual(transferErr.status, 401)
  assert.strictEqual(transferErr.code, "TRANSFER_REJECTED")
})

it('Android loopback Signal bridge adapter rejects non-loopback http service URLs, fails closed on missing bridge safety-number endpoints, resolves string bridge IDs, and enforces loopback safety/mute/forward invariants (spec/signal/conversation.md, "Story: Read and write a Signal conversation safely")', async () => {
  let urlErr: unknown
  try {
    createSignalServiceHttpApi("http://signal.test")
  } catch (err) {
    urlErr = err
  }
  assert.ok(urlErr instanceof SignalWireError)
  assert.strictEqual(urlErr.code, "SIGNAL_INVALID_SERVICE_URL")

  const bridge = await startMockAlphaSignalBridge(Buffer.from("small").toString("base64"))
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-safety-"))
  try {
    bridge.state.connected = true
    bridge.state.aci = OWNER_UUID
    bridge.state.deviceId = 2
    bridge.state.deviceName = "Alpha Pixel"
    const { api, callRoute } = await openLoopbackHarness(bridge.baseUrl, join(tempDir, "safety-session.json"))
    await callRoute("GET", "/api/signal/account/status")
    await callRoute("GET", "/api/signal/account/chats")

    const safetyGet = await callRoute("GET", "/api/signal/account/safety-number/{chatId}", {
      parameters: [["chatId", `aci:${PEER_UUID}`]],
    })
    assert.strictEqual(safetyGet.status, 501)
    assert.strictEqual((safetyGet.body as { error?: { code: string } }).error?.code, "BRIDGE_UNSUPPORTED")

    const safetyVerify = await callRoute("POST", "/api/signal/account/safety-number/{chatId}/verify", {
      parameters: [["chatId", `aci:${PEER_UUID}`]],
    })
    assert.strictEqual(safetyVerify.status, 501)
    assert.strictEqual((safetyVerify.body as { error?: { code: string } }).error?.code, "BRIDGE_UNSUPPORTED")

    const muteRes = await callRoute("POST", "/api/signal/account/chats/{id}/mute", {
      parameters: [["id", `aci:${PEER_UUID}`]],
      body: { muted: true, mutedUntil: Date.now() + 60_000 },
    })
    assert.strictEqual(muteRes.status, 200)
    const unmuteRes = await callRoute("POST", "/api/signal/account/chats/{id}/mute", {
      parameters: [["id", `aci:${PEER_UUID}`]],
      body: { muted: false },
    })
    assert.strictEqual(unmuteRes.status, 200)
    const unmutedChat = await api.chat(`aci:${PEER_UUID}`, new AbortController().signal)
    assert.strictEqual(unmutedChat?.muted, false)
    assert.strictEqual(unmutedChat?.mutedUntil, undefined)

    const historyRes = await callRoute("GET", "/api/signal/account/history", {
      query: [["chat", `aci:${PEER_UUID}`], ["limit", "10"]],
    })
    const histMsg = (historyRes.body as { messages: Array<{ id: number }> }).messages[0]
    assert.ok(histMsg !== undefined)
    await callRoute("POST", "/api/signal/account/delete", {
      body: { chat: `aci:${PEER_UUID}`, message: histMsg.id, forEveryone: false },
    })
    const fwdDeleted = await callRoute("POST", "/api/signal/account/forward", {
      body: { fromChat: `aci:${PEER_UUID}`, toChat: `aci:${PEER_UUID}`, message: histMsg.id },
    })
    assert.strictEqual(fwdDeleted.status, 404)
  } finally {
    await bridge.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

it('rejects a refused device link instead of fabricating a linked session (spec/signal/account.md, "Story: Create, link, manage and migrate my Signal account safely")', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify({ code: "LINK_REJECTED" }), { status: 401, headers: { "Content-Type": "application/json" } }))
  let linkErr: unknown
  try {
    await createSignalServiceHttpApi("https://signal.test").finishLink("Phone", new AbortController().signal)
  } catch (err) {
    linkErr = err
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.ok(linkErr instanceof SignalWireError)
  assert.strictEqual(linkErr.status, 401)
  assert.strictEqual(linkErr.code, "LINK_REJECTED")
})
