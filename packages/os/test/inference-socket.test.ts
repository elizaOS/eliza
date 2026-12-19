// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"
import { Buffer } from "node:buffer"
import fsp from "node:fs/promises"
import { createServer, type Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { exchange, floatsFromBase64, floatsToBase64, HostUnreachable } from "../src/inference/socket.vibe"

async function withSocketServer(prefix: string, onRequest: (socket: Socket) => void, run: (sockPath: string) => Promise<void>) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  const sockPath = path.join(dir, "host.sock")
  const server = createServer((socket) => {
    socket.once("data", () => onRequest(socket))
  })
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()))
  try {
    await run(sockPath)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

describe('on-device inference socket framing and base64 float decoding (spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone")', () => {
  it("round-trips valid Float32Array samples and rejects non-canonical or malformed base64 payloads", () => {
    const samples = new Float32Array([0.25, -0.5, 1.5])
    const encoded = floatsToBase64(samples)
    expect(Array.from(floatsFromBase64(encoded) ?? [])).toEqual([0.25, -0.5, 1.5])
    expect(floatsFromBase64("AAAAA=")).toBeUndefined()
    expect(floatsFromBase64("AAAAAA=")).toBeUndefined()
    expect(floatsFromBase64("AAAAAA")).toBeUndefined()
    expect(floatsFromBase64("AAAAAB==")).toBeUndefined()
    expect(floatsFromBase64("")).toBeUndefined()
  })

  it("rejects response frames exceeding the 16 MiB inference frame limit immediately on the header", async () => {
    await withSocketServer("eliza-infer-sock-", (socket) => {
      const oversizedHead = Buffer.alloc(4)
      oversizedHead.writeInt32BE(16 * 1024 * 1024 + 1, 0)
      socket.end(oversizedHead)
    }, async (sockPath) => {
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(HostUnreachable)
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(/oversized frame/i)
    })
  })

  it("refuses a request frame over the 16 MiB limit before connecting", async () => {
    await expect(exchange("/nonexistent/eliza-infer.sock", { op: "synthesize", text: "x".repeat(16 * 1024 * 1024) })).rejects.toThrow(/exceeds the inference frame limit/i)
  })

  it("keeps at most eight idle host connections", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-infer-idle-"))
    const servers: Array<ReturnType<typeof createServer>> = []
    const open = new Set<Socket>()
    let closed = 0
    try {
      for (let i = 0; i < 10; i += 1) {
        const sockPath = path.join(dir, `host-${i}.sock`)
        const server = createServer((socket) => {
          open.add(socket)
          socket.on("close", () => { closed += 1; open.delete(socket) })
          socket.once("data", () => {
            const body = Buffer.from(JSON.stringify({ ok: true }), "utf8")
            const head = Buffer.alloc(4)
            head.writeInt32BE(body.length, 0)
            socket.write(Buffer.concat([head, body]))
          })
        })
        servers.push(server)
        await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()))
        await expect(exchange(sockPath, { op: "capabilities" })).resolves.toEqual({ ok: true })
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(closed).toBeGreaterThanOrEqual(2)
      expect(open.size).toBeLessThanOrEqual(8)
    } finally {
      for (const socket of open) socket.destroy()
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it("accepts a well-formed JSON frame over a local socket", async () => {
    await withSocketServer("eliza-infer-ok-", (socket) => {
      const body = Buffer.from(JSON.stringify({ ok: true, synthesis: true, transcription: false }), "utf8")
      const head = Buffer.alloc(4)
      head.writeInt32BE(body.length, 0)
      socket.end(Buffer.concat([head, body]))
    }, async (sockPath) => {
      const answer = await exchange(sockPath, { op: "capabilities" })
      expect(answer).toEqual({ ok: true, synthesis: true, transcription: false })
    })
  })
})
