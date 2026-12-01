// spec/cloud/deployment.md, "An instance starts only for an accepted profile, on its environment's own readable database, seeded only in staging, with loopback delivery only on PGlite"
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

export type DatabaseSetup = (db: PGlite) => Promise<unknown>;

export interface ServedDatabase {
  readonly url: string;
  close(): Promise<void>;
}

export async function serveDatabase(setup?: DatabaseSetup): Promise<ServedDatabase> {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 10 });
  const close = async () => {
    try {
      await server.stop();
    } finally {
      await db.close();
    }
  };
  try {
    await setup?.(db);
    await server.start();
  } catch (cause) {
    await close();
    throw cause;
  }
  return { url: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`, close };
}

export async function serveInferenceCache(beforeCommand?: (name: string, args: ReadonlyArray<string | number>) => void | Promise<void>, afterCommand?: (args: ReadonlyArray<string | number>, result: unknown) => void | Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "inference-cache-"));
  const socket = join(directory, "redis.sock");
  const process = spawn("redis-server", ["--port", "0", "--unixsocket", socket, "--save", "", "--appendonly", "no"], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(process, "exit");
  const execute = promisify(execFile);
  const token = "local-inference-cache";
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403).end();
        return;
      }
      const args: unknown = JSON.parse(await text(req));
      if (!Array.isArray(args) || !args.every((arg: unknown) => typeof arg === "string" || typeof arg === "number")) {
        res.writeHead(400).end();
        return;
      }
      await beforeCommand?.(String(args[0]).toUpperCase(), args);
      const { stdout } = await execute("redis-cli", ["-s", socket, "--json", ...args.map(String)]);
      const result: unknown = JSON.parse(stdout);
      await afterCommand?.(args, result);
      res.end(JSON.stringify({ result }));
    } catch {
      res.writeHead(502).end();
    }
  });
  const close = async () => {
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    if (process.exitCode === null && process.signalCode === null) process.kill();
    await exited.catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await Promise.race([
      new Promise<void>((ready) => {
        let output = "";
        process.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("Ready to accept connections")) ready();
        });
      }),
      exited.then(() => { throw new Error("Redis exited during startup"); }),
    ]);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("cache test server needs a TCP port");
    return { url: `http://127.0.0.1:${address.port}`, token, close };
  } catch (error) {
    await close();
    throw error;
  }
}
