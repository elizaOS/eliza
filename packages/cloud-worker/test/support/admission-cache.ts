// spec/cloud/shared/metering.md, "A cached credential can use a prepaid service ticket only before both expire"
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function serveAdmissionCache(before?: (command: readonly (string | number)[]) => void | Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "eliza-paid-"));
  const socket = path.join(dir, "redis.sock");
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const config = path.join(dir, "cert.conf");
  const trusted = getCACertificates("default");
  const token = "isolated-inference-fixture";
  const redis = spawn("redis-server", ["--port", "0", "--unixsocket", socket, "--dir", dir, "--appendonly", "yes", "--appendfsync", "always"], { stdio: ["ignore", "pipe", "pipe"] });
  const stopped = once(redis, "exit");
  const ready = new Promise<void>((resolve, reject) => {
    redis.once("error", reject);
    const lines = createInterface({ input: redis.stdout });
    lines.on("line", (line) => { if (line.includes("ready to accept connections") || line.includes("Ready to accept connections")) resolve(); });
    redis.once("exit", () => { lines.close(); reject(new Error("Redis stopped before accepting the test connection")); });
  });
  const command = async (...args: (string | number)[]): Promise<unknown> => {
    const { stdout } = await execute("redis-cli", ["-s", socket, "--json", ...args.map(String)]);
    return JSON.parse(stdout) as unknown;
  };
  const stop = async () => {
    if (redis.exitCode === null && redis.signalCode === null) redis.kill();
    await stopped;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await ready;
    await writeFile(config, "[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=127.0.0.1\n[extensions]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=digitalSignature,keyEncipherment,keyCertSign\n");
    await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert, "-config", config]);
    const certificate = await readFile(cert, "utf8");
    const server = createServer({ key: await readFile(key), cert: certificate }, async (request, response) => {
      if (request.method !== "POST" || request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const args: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!Array.isArray(args) || !args.every((arg): arg is string | number => typeof arg === "string" || typeof arg === "number")) throw new Error("invalid command");
        await before?.(args);
        const result = await command(...args);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result }));
      } catch {
        response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid command" }));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("test gateway did not acquire a port");
    setDefaultCACertificates([...trusted, certificate]);
    return { origin: `https://127.0.0.1:${address.port}`, token, command, async close() {
      setDefaultCACertificates(trusted);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await stop();
    } };
  } catch (cause) { await stop(); throw cause; }
}
