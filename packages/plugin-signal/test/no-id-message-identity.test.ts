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
      if (req.url?.includes("/messages")) {
        send({ ok: true, messages: [
          { chatId: PEER, senderId: PEER, timestamp: 1700000007000, text: "first", out: false },
          { chatId: PEER, senderId: PEER, timestamp: 1700000007000, text: "second", out: false },
        ] })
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
    const page = await api.history(chat, "", 10, signal)
    assert.strictEqual(page.messages.length, 2)
    assert.notStrictEqual(page.messages[0]?.id, page.messages[1]?.id)
    const again = await api.history(chat, "", 10, signal)
    assert.deepStrictEqual(again.messages.map((m) => m.id), page.messages.map((m) => m.id))
    await api.close()
  })
  try Effect.tryPromise(() => new Promise<void>((resolve) => server.close(() => resolve())))
})
