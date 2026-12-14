// spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import http from "node:http"
import { assert, it } from "@effect/vitest"
import { createAndroidLoopbackSignalApi } from "../src/account/backend-loopback.ts"

const PEER = "550e8400-e29b-41d4-a716-446655440000"

it.effect("regression", effect () => {
  const server = http.createServer((req, res) => {
    const send = (payload: Record<string, unknown>) => {
      const text = JSON.stringify(payload)
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) })
      res.end(text)
    }
    req.resume()
    req.on("end", () => {
      if (req.url?.startsWith("/chats?")) {
        send({ ok: true, chats: [{ id: PEER, type: "direct", title: "Alice", unreadCount: 3 }] })
      } else if (req.url?.includes("/messages")) {
        send({ ok: true, messages: [3, 2, 1].map((id) => ({
          id, chatId: PEER, senderId: PEER, timestamp: 1700000000000 + id * 1000, text: `m${id}`, out: false,
        })) })
      } else {
        send({ ok: true })
      }
    })
  })
  try Effect.tryPromise(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("no port")
    const api = createAndroidLoopbackSignalApi(`http://127.0.0.1:${address.port}`, "test-token-1234567890")
    const signal = new AbortController().signal
    const chat = `aci:${PEER}`
    await api.history(chat, "", 10, signal)
    const partial = await api.markRead(chat, 2, signal)
    assert.strictEqual(partial.unread, 1)
    const done = await api.markRead(chat, 3, signal)
    assert.strictEqual(done.unread, 0)
    await api.close()
  })
  try Effect.tryPromise(() => new Promise<void>((resolve) => server.close(() => resolve())))
})
