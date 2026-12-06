// spec/computerUse/index.md, "Story: Control an authorized computer session"
import { createHash } from "node:crypto"
import fsp from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

export interface FileJourneyFixture {
  readonly root: string
  readonly canonicalTarget: string
  readonly nestedWritePath: string
  readonly expectedCanonicalWritePath: string
  readonly loopPath: string
  readonly danglingPath: string
  readonly notDirPath: string
  readonly cleanup: () => Promise<void>
}

export async function createFileJourneyFixture(): Promise<FileJourneyFixture> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "computeruse-journey-"))
  const realTarget = path.join(root, "real-target")
  const linkDir = path.join(root, "link-dir")
  const loopA = path.join(root, "loop-a")
  const loopB = path.join(root, "loop-b")
  const dangling = path.join(root, "dangling-link")
  const plainFile = path.join(root, "plain.txt")
  await fsp.mkdir(realTarget)
  await fsp.symlink(realTarget, linkDir)
  await fsp.symlink(loopB, loopA)
  await fsp.symlink(loopA, loopB)
  await fsp.symlink(path.join(root, "missing-target", "secret.txt"), dangling)
  await fsp.writeFile(plainFile, "hello", "utf8")
  const canonicalTarget = await fsp.realpath(realTarget)
  return {
    root,
    canonicalTarget,
    nestedWritePath: path.join(linkDir, "new-sub", "deeper", "note.txt"),
    expectedCanonicalWritePath: path.join(canonicalTarget, "new-sub", "deeper", "note.txt"),
    loopPath: path.join(loopA, "note.txt"),
    danglingPath: dangling,
    notDirPath: path.join(plainFile, "child.txt"),
    cleanup: () => fsp.rm(root, { recursive: true, force: true }),
  }
}

export async function startClosingCdpWsServer(): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = http.createServer()
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"]
    if (typeof key !== "string") {
      socket.destroy()
      return
    }
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64")
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.once("data", () => {
      socket.end(Buffer.from([0x88, 0x00]))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as AddressInfo
  return {
    url: `ws://127.0.0.1:${address.port}/devtools/page/test`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
