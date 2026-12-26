import http from "node:http"
import { assert, it } from "@effect/vitest"
import { createAndroidLoopbackSignalApi } from "../src/account/backends.ts"

const PEER_UUID = "550e8400-e29b-41d4-a716-446655440000"

it("re-pinning a loopback message without an expiry clears the previous pinnedUntil", async () => {
  const server = http.createServer((req, res) => {
    const sendJson = (payload: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify(payload), "utf8")
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length })
      res.end(body)
    }
    req.resume()
    req.on("end", () => {
      const path = (req.url ?? "/").split("?")[0]
      if (path === "/chats") {
        sendJson({ ok: true, chats: [{ id: PEER_UUID, type: "direct", title: "Alice", aci: PEER_UUID, unreadCount: 0 }] })
        return
      }
      if (path === `/chats/${PEER_UUID}/pin-message`) {
        sendJson({ ok: true })
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: false, code: "NOT_FOUND" }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr !== null ? addr.port : 0
  try {
    const api = createAndroidLoopbackSignalApi(`http://127.0.0.1:${port}`, "test-token-1234567890", 10_000)
    const signal = new AbortController().signal
    await api.chats({ filter: "all", query: "", cursor: "", limit: 25 }, signal)
    await api.pinMessage?.(`aci:${PEER_UUID}`, 1, 1700003600000, signal)
    const pinned = await api.chats({ filter: "all", query: "", cursor: "", limit: 25 }, signal)
    assert.strictEqual(pinned.chats[0]?.pinnedMessageId, 1)
    assert.strictEqual(pinned.chats[0]?.pinnedUntil, 1700003600000)
    await api.pinMessage?.(`aci:${PEER_UUID}`, 2, undefined, signal)
    const repinned = await api.chats({ filter: "all", query: "", cursor: "", limit: 25 }, signal)
    assert.strictEqual(repinned.chats[0]?.pinnedMessageId, 2)
    assert.strictEqual(repinned.chats[0]?.pinnedUntil, undefined)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
