import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, it } from "@effect/vitest"
import { createAndroidLoopbackSignalApi } from "../src/account/backends.ts"

const OWNER_UUID = "11111111-2222-3333-4444-555555555555"
const PEER_UUID = "550e8400-e29b-41d4-a716-446655440000"

it("loopback bridge fractional positive fields do not decode as zero", async () => {
  const server = http.createServer((req, res) => {
    const sendJson = (payload: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify(payload), "utf8")
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length })
      res.end(body)
    }
    const path = (req.url ?? "/").split("?")[0]
    if (path === "/status") {
      sendJson({ ok: true, connected: true, aci: OWNER_UUID, deviceId: 2, deviceName: "Alpha Pixel" })
      return
    }
    if (path === "/chats") {
      sendJson({ ok: true, chats: [{ id: PEER_UUID, type: "direct", title: "Alice", aci: PEER_UUID, unreadCount: 0 }] })
      return
    }
    if (path === `/chats/${PEER_UUID}/messages`) {
      sendJson({
        ok: true,
        messages: [
          {
            id: 10,
            chatId: PEER_UUID,
            senderId: PEER_UUID,
            text: "fractional",
            timestamp: 1700000004000,
            replyTo: 0.5,
            editCount: 0.5,
            editedAt: 0.5,
            attachments: [{ id: "att-1", contentType: "image/png", size: 16, width: 0.5, height: 0.5, duration: 0.5 }],
          },
          {
            id: 11,
            chatId: PEER_UUID,
            senderId: PEER_UUID,
            text: "valid",
            timestamp: 1700000005000,
            replyTo: 2.9,
            attachments: [{ id: "att-2", contentType: "image/png", size: 16, width: 640.9, height: 480.9 }],
          },
        ],
      })
      return
    }
    res.writeHead(404, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ ok: false, code: "NOT_FOUND" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr !== null ? addr.port : 0
  const tempDir = mkdtempSync(join(tmpdir(), "eliza-signal-fractional-"))
  try {
    const stateFile = join(tempDir, "state.json")
    writeFileSync(stateFile, JSON.stringify({ overlays: { [`aci:${PEER_UUID}`]: { pinnedMessageId: 0.5 } } }), "utf8")
    const api = createAndroidLoopbackSignalApi(`http://127.0.0.1:${port}`, "test-token-1234567890", 10_000, { stateFile })
    const signal = new AbortController().signal
    await api.restore("", signal)
    const page = await api.chats({ filter: "all", query: "", cursor: "", limit: 25 }, signal)
    assert.strictEqual(page.chats[0]?.pinnedMessageId, undefined)
    const history = await api.history(`aci:${PEER_UUID}`, "", 25, signal)
    const fractional = history.messages.find((m) => m.id === 10)
    const valid = history.messages.find((m) => m.id === 11)
    assert.ok(fractional !== undefined)
    assert.strictEqual(fractional.replyTo, undefined)
    assert.strictEqual(fractional.editCount, undefined)
    assert.strictEqual(fractional.editedAt, undefined)
    assert.strictEqual(fractional.attachments?.[0]?.width, undefined)
    assert.strictEqual(fractional.attachments?.[0]?.height, undefined)
    assert.strictEqual(fractional.attachments?.[0]?.duration, undefined)
    assert.ok(valid !== undefined)
    assert.strictEqual(valid.replyTo, 2)
    assert.strictEqual(valid.attachments?.[0]?.width, 640)
    assert.strictEqual(valid.attachments?.[0]?.height, 480)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(tempDir, { recursive: true, force: true })
  }
})
