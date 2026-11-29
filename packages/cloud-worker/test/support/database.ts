// spec/cloud/deployment.md, "An instance starts only for an accepted profile, on its environment's own readable database, seeded only in staging, with loopback delivery only on PGlite"
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

export type DatabaseSetup = (db: PGlite) => Promise<unknown>;

export interface ServedDatabase {
  readonly url: string;
  close(): Promise<void>;
}

export interface PgliteSocket {
  readonly connection: string;
  stop(): Promise<void>;
}

const rollbackPayload = (() => {
  const body = Buffer.from("ROLLBACK\0", "utf8");
  const frame = Buffer.alloc(5 + body.length);
  frame[0] = 0x51;
  frame.writeInt32BE(4 + body.length, 1);
  body.copy(frame, 5);
  return frame;
})();

function createTurnLock() {
  let owner: number | null = null;
  const waiters: Array<{ readonly connId: number; readonly resolve: () => void }> = [];
  return {
    acquire(connId: number): Promise<void> {
      if (owner === null || owner === connId) {
        owner = connId;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        waiters.push({ connId, resolve });
      });
    },
    release(connId: number): void {
      if (owner !== connId) return;
      const next = waiters.shift();
      if (next !== undefined) {
        owner = next.connId;
        next.resolve();
      } else {
        owner = null;
      }
    },
  };
}

export async function startPgliteSocket(db: PGlite): Promise<PgliteSocket> {
  const backend = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 16 });
  await backend.start();
  const [upstreamHost, portText] = backend.getServerConn().split(":");
  const upstreamPort = Number(portText);
  const lock = createTurnLock();
  const sockets = new Set<Socket>();
  let nextConnId = 1;
  let stopping = false;

  const proxy = createServer((client) => {
    if (stopping) {
      client.destroy();
      return;
    }
    const connId = nextConnId++;
    client.setNoDelay(true);
    const upstream = createConnection({ host: upstreamHost, port: upstreamPort });
    upstream.setNoDelay(true);
    sockets.add(client);
    sockets.add(upstream);

    const upstreamReady = new Promise<boolean>((resolve) => {
      upstream.once("connect", () => resolve(true));
      upstream.once("error", () => resolve(false));
      upstream.once("close", () => resolve(false));
    });

    let upstreamBuf: Buffer = Buffer.alloc(0);
    let inStartup = false;
    let turnDone: ((status: number) => void) | null = null;
    let inTransaction = false;
    let started = false;
    let clientBuf: Buffer = Buffer.alloc(0);
    let extended: Buffer[] = [];
    let queue: Promise<void> = Promise.resolve();

    const finishTurn = (status: number) => {
      const done = turnDone;
      turnDone = null;
      inStartup = false;
      done?.(status);
    };

    upstream.on("data", (chunk: Buffer) => {
      if (!client.destroyed && client.writable) client.write(chunk);
      upstreamBuf = Buffer.concat([upstreamBuf, chunk]);
      while (upstreamBuf.length >= 5) {
        const tag = upstreamBuf[0] ?? 0;
        const size = 1 + upstreamBuf.readInt32BE(1);
        if (upstreamBuf.length < size) break;
        const status = tag === 0x5a && size >= 6 ? (upstreamBuf[5] ?? 0x49) : 0x49;
        upstreamBuf = upstreamBuf.subarray(size);
        if (tag === 0x5a || (inStartup && tag === 0x45)) finishTurn(status);
      }
    });

    upstream.on("error", () => {
      finishTurn(0x49);
      if (!client.destroyed) client.destroy();
    });

    upstream.on("close", () => {
      sockets.delete(upstream);
      finishTurn(0x49);
      if (!client.destroyed) client.destroy();
    });

    const runTurn = async (payload: Buffer, startup: boolean): Promise<number> => {
      const connected = await upstreamReady;
      if (!connected || upstream.destroyed || !upstream.writable) return 0x49;
      return new Promise<number>((resolve) => {
        inStartup = startup;
        turnDone = resolve;
        upstream.write(payload);
      });
    };

    const enqueue = (work: () => Promise<void>) => {
      queue = queue.then(work, work);
    };

    const runLockedTurn = (payload: Buffer, startup: boolean) => {
      enqueue(async () => {
        await lock.acquire(connId);
        try {
          const status = await runTurn(payload, startup);
          inTransaction = status !== 0x49;
        } finally {
          if (!inTransaction) lock.release(connId);
        }
      });
    };

    const cleanup = () => {
      sockets.delete(client);
      enqueue(async () => {
        try {
          if (inTransaction && !upstream.destroyed && upstream.writable) {
            await runTurn(rollbackPayload, false);
          }
        } finally {
          inTransaction = false;
          lock.release(connId);
          if (!upstream.destroyed) upstream.destroy();
        }
      });
    };

    client.on("data", (chunk: Buffer) => {
      clientBuf = Buffer.concat([clientBuf, chunk]);
      while (clientBuf.length > 0) {
        if (!started) {
          if (clientBuf.length < 8) break;
          const length = clientBuf.readInt32BE(0);
          const code = clientBuf.readInt32BE(4);
          if (length === 8 && code === 80877103) {
            clientBuf = clientBuf.subarray(8);
            if (!client.destroyed && client.writable) client.write(Buffer.from([0x4e]));
            continue;
          }
          if (length === 16 && code === 80877102) {
            clientBuf = clientBuf.subarray(16);
            client.end();
            break;
          }
          if (length < 8 || clientBuf.length < length) break;
          const msg = Buffer.from(clientBuf.subarray(0, length));
          clientBuf = clientBuf.subarray(length);
          started = true;
          runLockedTurn(msg, true);
          continue;
        }
        if (clientBuf.length < 5) break;
        const tag = clientBuf[0] ?? 0;
        const size = 1 + clientBuf.readInt32BE(1);
        if (size < 5 || clientBuf.length < size) break;
        const msg = Buffer.from(clientBuf.subarray(0, size));
        clientBuf = clientBuf.subarray(size);
        if (tag === 0x58) {
          enqueue(async () => {
            try {
              if (inTransaction && !upstream.destroyed && upstream.writable) {
                await runTurn(rollbackPayload, false);
              }
            } finally {
              inTransaction = false;
              lock.release(connId);
              if (!upstream.destroyed) upstream.end();
              if (!client.destroyed) client.end();
            }
          });
          break;
        }
        if (tag === 0x51) {
          runLockedTurn(msg, false);
          continue;
        }
        if (tag === 0x53) {
          extended.push(msg);
          const batch = Buffer.concat(extended);
          extended = [];
          runLockedTurn(batch, false);
          continue;
        }
        extended.push(msg);
      }
    });

    client.on("error", cleanup);
    client.on("close", cleanup);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", () => {
        proxy.removeListener("error", reject);
        resolve();
      });
    });
  } catch (cause) {
    await backend.stop();
    throw cause;
  }

  const address = proxy.address() as AddressInfo;
  return {
    connection: `127.0.0.1:${address.port}`,
    async stop() {
      stopping = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
      });
      await backend.stop();
    },
  };
}

export async function serveDatabase(setup?: DatabaseSetup): Promise<ServedDatabase> {
  const db = await PGlite.create();
  let socket: PgliteSocket | undefined;
  const close = async () => {
    try {
      await socket?.stop();
    } finally {
      await db.close();
    }
  };
  try {
    await setup?.(db);
    socket = await startPgliteSocket(db);
  } catch (cause) {
    await close();
    throw cause;
  }
  return { url: `postgresql://postgres:postgres@${socket.connection}/postgres`, close };
}
