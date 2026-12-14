// spec/signal/conversation.md, "Story: Read and write a Signal conversation safely"
import http from "node:http"
import { assert, it } from "@effect/vitest"
import { createAndroidLoopbackSignalApi } from "../src/account/backend-loopback.ts"

const PEER = "550e8400-e29b-41d4-a716-446655440000"
const OTHER = "660e8400-e29b-41d4-a716-446655440000"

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
        send({ ok: true, chats: [
          { id: PEER, type: "direct", title: "Alice", unreadCount: 0 },
          { id: OTHER, type: "direct", title: "Bob", unreadCount: 0 },
        ] })
      }
      else if (req.url?.includes("/messages")) {
        send({ ok: true, messages: [{
          id: 9, chatId: PEER, senderId: PEER, timestamp: 1700000009000, text: "photos", out: false,
          attachments: [1, 2, 3, 4, 5].map((n) => ({ id: `att-${n}`, contentType: "image/png", size: 1 })),
        }] })
      }
      else {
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
    let code: string | undefined
    try {
      await api.forward(chat, `aci:${OTHER}`, 9, signal)
    } catch (error) {
      code = (error as { code?: string }).code
    }
    assert.strictEqual(code, "INVALID_ARGUMENT")
    await api.close()
  })
  try Effect.tryPromise(() => new Promise<void>((resolve) => server.close(() => resolve())))
})
