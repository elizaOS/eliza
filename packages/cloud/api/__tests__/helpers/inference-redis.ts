import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { RedisClient } from "bun";

function encodeResult(result: unknown): unknown {
  if (Array.isArray(result)) return result.map(encodeResult);
  return typeof result === "string"
    ? Buffer.from(result).toString("base64")
    : result;
}

export async function startInferenceRedis(
  beforeCommand: (command: string) => void | Promise<void>,
) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string")
    throw new Error("Expected a TCP listen address");
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  const redis = spawn(
    "redis-server",
    [
      "--bind",
      "127.0.0.1",
      "--port",
      String(address.port),
      "--save",
      "",
      "--appendonly",
      "no",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const client = new RedisClient(`redis://127.0.0.1:${address.port}`);
  try {
    await new Promise<void>((resolve, reject) => {
      redis.once("error", reject);
      redis.once("exit", (code) =>
        reject(new Error(`Redis exited during startup: ${code}`)),
      );
      redis.stdout.on("data", (chunk: Buffer) => {
        if (chunk.includes("Ready to accept connections")) resolve();
      });
    });
    await client.connect();
    const wire = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer fixture")
          return new Response(null, { status: 401 });
        const incoming: unknown = await request.json();
        if (!Array.isArray(incoming))
          return new Response(null, { status: 400 });
        async function execute(parts: unknown[]) {
          const name = String(parts[0]);
          await beforeCommand(name.toUpperCase());
          const answer = await client.send(name, parts.slice(1).map(String));
          return {
            result:
              request.headers.get("upstash-encoding") === "base64"
                ? encodeResult(answer)
                : answer,
          };
        }
        if (!Array.isArray(incoming[0]))
          return Response.json(await execute(incoming));
        const result = [];
        for (const command of incoming) result.push(await execute(command));
        return Response.json(result);
      },
    });
    return {
      client,
      bindings: {
        DIRECT_REDIS_BACKEND: "redis-rest",
        KV_REST_API_URL: wire.url.origin,
        KV_REST_API_TOKEN: "fixture",
        MOCK_REDIS: "0",
      },
      async close() {
        await wire.stop(true);
        client.close();
        redis.kill();
      },
    };
  } catch (error) {
    client.close();
    redis.kill();
    throw error;
  }
}
