// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"
import { Buffer } from "node:buffer"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { InstalledModel } from "../../src/inference/index.vibe"

export const bgeModel: InstalledModel = {
  model: {
    name: "bge-small-en-v1.5",
    source: { kind: "pinned", files: [{ path: "bge-small-en-v1.5-f16.gguf", sha256: "f0b2fef971e8366438bfd2d9aefea1b0115919389448806d290237f638bae999" }] },
    embedding: { space: { spaceModel: "BAAI/bge-small-en-v1.5", dimensions: 2, pooling: "ClsPooling" } },
  },
  directory: "/data/models/model2",
  files: ["/data/models/model2/bge-small-en-v1.5-f16.gguf"],
}

/** @throws {never} */
export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8")
  const head = Buffer.alloc(4)
  head.writeInt32BE(body.length)
  return Buffer.concat([head, body])
}

/** @throws {never} */
export async function listenInferenceSocket(
  prefix: string,
  onConnection: (socket: Socket) => void,
): Promise<{ readonly path: string; close(): Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const path = join(dir, "host.sock")
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    onConnection(socket)
  })
  await new Promise<void>((resolve) => server.listen(path, () => resolve()))
  return {
    path,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve() })
    }),
  }
}
