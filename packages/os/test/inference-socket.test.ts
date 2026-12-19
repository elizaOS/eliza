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
    socket.on("error", () => undefined)
    socket.on("data", () => onRequest(socket))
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

  it("does not reuse a connection that carried bytes past the answer frame", async () => {
    let requests = 0
    await withSocketServer("eliza-infer-surplus-", (socket) => {
      requests += 1
      const body = Buffer.from(JSON.stringify({ n: requests }), "utf8")
      const head = Buffer.alloc(4)
      head.writeInt32BE(body.length, 0)
      if (requests === 3) {
        socket.write(head)
        setTimeout(() => socket.write(body), 25)
        return
      }
      socket.write(requests === 1 ? Buffer.concat([head, body, Buffer.from([0, 0])]) : Buffer.concat([head, body]))
    }, async (sockPath) => {
      await expect(exchange(sockPath, { op: "capabilities" })).resolves.toEqual({ n: 1 })
      await expect(exchange(sockPath, { op: "capabilities" })).resolves.toEqual({ n: 2 })
      await expect(exchange(sockPath, { op: "capabilities" })).resolves.toEqual({ n: 3 })
    })
  })
})
