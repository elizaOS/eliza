// spec/elizaCloud/apiKeys.md, "Story: Mint a Cloud API key safely from chat"
import http from "node:http"
import type { IAgentRuntime, Memory, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/elizaCloud__apiKeys.conformance.ts"
import type { Event, KeyMintSession } from "../../gen/elizaCloud__apiKeys.ts"
import {
  CLOUD_AUTH_SERVICE_TYPE,
  CloudAuthService,
  createCloudApiKeyAction,
} from "../../src/index.vibe"

const OWNER_ID = "00000000-0000-0000-0000-000000000010" as UUID
const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID

interface KeyHarness {
  readonly auth: CloudAuthService
  readonly runtime: IAgentRuntime
  nextKeyId: string
  sessionAuthorized: boolean
  pendingAckResolve: (() => void) | undefined
  pendingAction: Promise<unknown> | undefined
}

const harnesses = new Map<string, KeyHarness>()
let server: http.Server | undefined
let baseUrl = ""
let activeKey = ""

async function ensureServer(): Promise<string> {
  if (server && baseUrl) return baseUrl
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const h = harnesses.get(activeKey)
      if (req.method === "POST" && req.url === "/api/v1/api-keys") {
        if (!h || !h.sessionAuthorized) {
          res.writeHead(401, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "session_required" }))
          return
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { name?: string }
        const id = h.nextKeyId
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          apiKey: { id, name: parsed.name ?? "key", key_prefix: "ek_live_" },
          plainKey: `ek_live_${id}_secret`,
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("Failed to bind api-keys conformance server")
  baseUrl = `http://127.0.0.1:${addr.port}`
  return baseUrl
}

async function getHarness(key: string): Promise<KeyHarness> {
  const url = await ensureServer()
  const existing = harnesses.get(key)
  if (existing) return existing
  const settings: Record<string, string> = {
    ELIZAOS_CLOUD_BASE_URL: url,
    ELIZAOS_CLOUD_API_KEY: "ek_test_driver_key",
    ELIZA_ADMIN_ENTITY_ID: OWNER_ID,
  }
  const authBox: { current: CloudAuthService | undefined } = { current: undefined }
  const runtime = {
    agentId: AGENT_ID,
    getSetting: (k: string) => settings[k],
    getService: (type: string) => (type === CLOUD_AUTH_SERVICE_TYPE ? authBox.current ?? null : null),
  } as unknown as IAgentRuntime
  authBox.current = new CloudAuthService(runtime)
  const h: KeyHarness = {
    auth: authBox.current,
    runtime,
    nextKeyId: "",
    sessionAuthorized: true,
    pendingAckResolve: undefined,
    pendingAction: undefined,
  }
  harnesses.set(key, h)
  return h
}

function ownerMessage(text: string): Memory {
  return {
    id: "00000000-0000-0000-0000-000000000099",
    entityId: OWNER_ID,
    agentId: AGENT_ID,
    roomId: "00000000-0000-0000-0000-000000000020",
    content: { text },
  }
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    for (const h of harnesses.values()) {
      h.pendingAckResolve?.()
      if (h.pendingAction) await h.pendingAction.catch(() => undefined)
    }
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = await getHarness(key)
    if (event.type === "bindKeySession") {
      const cur = h.auth.getKeyMintState()
      if (event.accountId === "" || event.epoch <= cur.epoch) {
        return "refused"
      }
      if (h.pendingAckResolve) {
        h.pendingAckResolve()
        h.pendingAckResolve = undefined
        if (h.pendingAction) {
          await h.pendingAction.catch(() => undefined)
          h.pendingAction = undefined
        }
      }
      const res = h.auth.bindKeySession(event.accountId, event.epoch)
      if (res.accepted) {
        h.auth.attachSession(event.accountId, baseUrl, event.accountId, { epoch: event.epoch, originAllowed: true })
      }
      return res.accepted ? "accepted" : "refused"
    }
    if (event.type === "mintApiKey") {
      const state = h.auth.getKeyMintState()
      if (state.accountId === "" || event.keyId === "" || state.plainKeyRevealed) {
        return "refused"
      }
      activeKey = key
      h.nextKeyId = event.keyId
      h.sessionAuthorized = event.sessionAuthorized
      const keyName = event.nameAllowed ? `k-${event.keyId}` : "agent-sandbox:reserved"
      let notifyCallbackReached: (() => void) | undefined
      const callbackReached = new Promise<void>((resolve) => {
        notifyCallbackReached = resolve
      })
      const ackGate = new Promise<void>((resolve) => {
        h.pendingAckResolve = resolve
      })
      const actionPromise = createCloudApiKeyAction.handler(
        h.runtime,
        ownerMessage(`create key "${keyName}"`),
        undefined,
        { parameters: { name: keyName } },
        async () => {
          if (h.auth.getKeyMintState().plainKeyRevealed) {
            notifyCallbackReached?.()
            await ackGate
          }
          return []
        },
      )
      h.pendingAction = actionPromise
      const winner = await Promise.race([
        callbackReached.then(() => "revealed" as const),
        actionPromise.then((res) => ({ kind: "done" as const, res })),
      ])
      if (winner === "revealed") {
        return "accepted"
      }
      h.pendingAckResolve = undefined
      h.pendingAction = undefined
      return "refused"
    }
    if (event.type === "acknowledgePlainKey") {
      if (!h.pendingAckResolve || !h.auth.getKeyMintState().plainKeyRevealed) {
        return "refused"
      }
      const release = h.pendingAckResolve
      h.pendingAckResolve = undefined
      release()
      if (h.pendingAction) {
        await h.pendingAction.catch(() => undefined)
        h.pendingAction = undefined
      }
      return "accepted"
    }
    if (h.pendingAckResolve) {
      h.pendingAckResolve()
      h.pendingAckResolve = undefined
      if (h.pendingAction) {
        await h.pendingAction.catch(() => undefined)
        h.pendingAction = undefined
      }
    }
    const cleared = h.auth.clearKeySessionState()
    return cleared.accepted ? "accepted" : "refused"
  },
  async observe(key: string): Promise<KeyMintSession> {
    const h = await getHarness(key)
    return h.auth.getKeyMintState()
  },
  async [Symbol.asyncDispose]() {
    await this.reset()
    if (server) {
      const closing = server
      server = undefined
      baseUrl = ""
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
  },
}

export const options = { keys: ["a", "b"] }
