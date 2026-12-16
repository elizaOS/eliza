import { once } from "node:events"
import { readdir, readFile } from "node:fs/promises"
import { createConnection, createServer, type Socket } from "node:net"
import { PGlite } from "@electric-sql/pglite"
import { PGLiteSocketServer } from "@electric-sql/pglite-socket"
import { Client } from "pg"

export const webRequest = (url: string, init?: RequestInit) => new Request(url, init)

const standaloneMigrations = [
  "0001_foundation.sql",
  "0101_identity_transport.sql",
  "0102_checkout_transport.sql",
  "0103_google_connections.sql",
  "0104_speech.sql",
  "0105_code_challenges.sql",
  "0106_google_actions.sql",
  "0107_password_backups.sql",
  "0108_password_backup_device_binding.sql",
]

const SSL_REQUEST_CODE = 80877103
const MSG_QUERY = 0x51
const MSG_SYNC = 0x53
const MSG_TERMINATE = 0x58
const MSG_READY = 0x5a
const READY_IDLE = 0x49

function parseClientFrames(buffer: Buffer, startupDone: boolean) {
  let offset = 0
  let turnComplete = false
  let sawStartup = startupDone
  let sslRequest = false
  let terminate = false
  let malformed = false
  while (offset < buffer.length) {
    if (!sawStartup) {
      if (buffer.length - offset < 8) break
      const length = buffer.readInt32BE(offset)
      if (length < 8) {
        malformed = true
        break
      }
      if (buffer.length - offset < length) break
      const code = buffer.readInt32BE(offset + 4)
      offset += length
      if (code === SSL_REQUEST_CODE) {
        sslRequest = true
        turnComplete = true
        break
      }
      sawStartup = true
      turnComplete = true
      break
    }
    if (buffer.length - offset < 5) break
    const type = buffer[offset]
    const length = buffer.readInt32BE(offset + 1)
    if (length < 4) {
      malformed = true
      break
    }
    const total = 1 + length
    if (buffer.length - offset < total) break
    offset += total
    if (type === MSG_QUERY || type === MSG_SYNC) {
      turnComplete = true
      break
    }
    if (type === MSG_TERMINATE) {
      terminate = true
      break
    }
  }
  return { offset, turnComplete, sawStartup, sslRequest, terminate, malformed }
}

function parseServerReady(buffer: Buffer, expectSslReply: boolean) {
  if (expectSslReply) {
    return buffer.length < 1
      ? { offset: 0, readyStatus: undefined, sslReplied: false }
      : { offset: 1, readyStatus: READY_IDLE, sslReplied: true }
  }
  let offset = 0
  let readyStatus: number | undefined
  while (offset + 5 <= buffer.length) {
    const type = buffer[offset]
    const length = buffer.readInt32BE(offset + 1)
    if (length < 4) break
    const total = 1 + length
    if (offset + total > buffer.length) break
    if (type === MSG_READY && total === 6) readyStatus = buffer[offset + 5]
    offset += total
  }
  return { offset, readyStatus, sslReplied: false }
}

async function startSerializedSocketProxy(database: PGlite, target: string) {
  const separator = target.lastIndexOf(":")
  const host = target.slice(0, separator)
  const port = Number(target.slice(separator + 1))
  let locked = false
  const waiters: Array<() => void> = []
  const acquire = () => locked
    ? new Promise<void>((resolve) => { waiters.push(resolve) })
    : (locked = true, Promise.resolve())
  const release = () => {
    const next = waiters.shift()
    if (next) next()
    else locked = false
  }
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = createConnection({ host, port })
    sockets.add(client)
    sockets.add(upstream)
    let clientBuffer: Buffer = Buffer.alloc(0)
    let serverBuffer: Buffer = Buffer.alloc(0)
    let startupDone = false
    let holdsLock = false
    let awaitingReady = false
    let expectSsl = false
    let pumping = false
    let closed = false
    const finishLock = () => {
      if (!holdsLock) return
      holdsLock = false
      release()
    }
    const onClose = () => {
      if (closed) return
      closed = true
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      if (!holdsLock) {
        upstream.destroy()
        return
      }
      const releaseClosed = () => {
        void database.runExclusive(async () => {
          if (database.isInTransaction()) await database.exec("ROLLBACK")
        }).catch(() => undefined).finally(finishLock)
      }
      if (upstream.closed) {
        releaseClosed()
      } else {
        upstream.once("close", releaseClosed)
        upstream.destroy()
      }
    }
    const pump = async () => {
      if (pumping) return
      pumping = true
      try {
        while (!closed && !awaitingReady) {
          const parsed = parseClientFrames(clientBuffer, startupDone)
          if (parsed.malformed) {
            onClose()
            return
          }
          if (parsed.offset === 0) return
          const chunk = clientBuffer.subarray(0, parsed.offset)
          clientBuffer = clientBuffer.subarray(parsed.offset)
          startupDone = parsed.sawStartup
          if (parsed.terminate) {
            upstream.write(chunk)
            return
          }
          if (!holdsLock) {
            await acquire()
            if (closed) {
              release()
              return
            }
            holdsLock = true
          }
          expectSsl = parsed.sslRequest
          awaitingReady = parsed.turnComplete
          upstream.write(chunk)
        }
      } finally {
        pumping = false
      }
      if (!closed && !awaitingReady && clientBuffer.length > 0) void pump()
    }
    client.on("data", (data: Buffer) => {
      clientBuffer = Buffer.concat([clientBuffer, data])
      void pump()
    })
    upstream.on("data", (data: Buffer) => {
      if (!closed) client.write(data)
      serverBuffer = Buffer.concat([serverBuffer, data])
      const parsed = parseServerReady(serverBuffer, expectSsl)
      if (parsed.offset > 0) serverBuffer = serverBuffer.subarray(parsed.offset)
      if (parsed.sslReplied) expectSsl = false
      if (parsed.readyStatus !== undefined) {
        awaitingReady = false
        if (parsed.readyStatus === READY_IDLE) finishLock()
        void pump()
      }
    })
    client.on("close", onClose)
    upstream.on("close", onClose)
    client.on("error", onClose)
    upstream.on("error", onClose)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => { server.close(() => resolve()) })
    throw new Error("Missing serialized PGlite proxy address")
  }
  return {
    address: `127.0.0.1:${address.port}`,
    async close() {
      for (const peer of sockets) peer.destroy()
      await new Promise<void>((resolve) => { server.close(() => resolve()) })
    },
  }
}

export async function openBackupDatabase(existingStandalone = false) {
  const database = await PGlite.create()
  const socket = new PGLiteSocketServer({ db: database, host: "127.0.0.1", port: 0, maxConnections: 32 })
  let proxy: Awaited<ReturnType<typeof startSerializedSocketProxy>> | undefined
  try {
    await socket.start()
    const migrations = new URL("../../src/store/migrations/", import.meta.url)
    const available = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()
    const names = existingStandalone ? standaloneMigrations : available
    await database.exec("CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)")
    for (const name of names) {
      await database.exec(await readFile(new URL(name, migrations), "utf8"))
      await database.query("INSERT INTO schema_migrations (name, applied_at) VALUES ($1, 1)", [name])
    }
    proxy = await startSerializedSocketProxy(database, socket.getServerConn())
    const databaseUrl = "postgresql://postgres:postgres@" + proxy.address + "/postgres"
    const db = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 })
    await db.connect()
    const activeProxy = proxy
    return {
      db, databaseUrl, pendingMigrations: available.filter((name) => !names.includes(name)),
      async close() {
        try {
          await db.end()
        } finally {
          try {
            await activeProxy.close()
          } finally {
            try {
              await socket.stop()
            } finally {
              await database.close()
            }
          }
        }
      }
    }
  } catch (cause) {
    if (proxy) await proxy.close()
    await socket.stop()
    await database.close()
    throw cause
  }
}
