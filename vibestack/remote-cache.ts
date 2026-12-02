// Turbo's v8 artifact protocol: https://turborepo.dev/api/remote-cache-spec.
// R2 requires a known-length stream: https://developers.cloudflare.com/r2/api/workers/workers-api-reference/.
interface Artifact {
  size: number;
  httpEtag: string;
  customMetadata?: Record<string, string>;
}

export interface CacheBucket {
  get(key: string): Promise<(Artifact & { body: ReadableStream<Uint8Array> }) | null>;
  head(key: string): Promise<Artifact | null>;
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, options: {
    httpMetadata: { contentType: string };
    customMetadata: Record<string, string>;
  }): Promise<Artifact | null>;
}

export interface CacheEnvironment {
  CACHE_BUCKET: CacheBucket;
  CACHE_READ_TOKEN: string;
  CACHE_WRITE_TOKEN: string;
  /** Optional: boxes write only under box/ and read box/ before the main namespace. A value that is not a token, or is one of the other two, grants nothing. */
  CACHE_BOX_TOKEN?: string;
}

type Role = "read" | "write" | "box";

declare const FixedLengthStream: {
  new(length: number): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
};

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const PREFIX = "lalalune/vibestack/";
const HASH = /^[a-fA-F0-9]{1,128}$/;
const TOKEN = /^[!-~]{32,512}$/;
const METADATA = ["x-artifact-duration", "x-artifact-tag", "x-artifact-sha", "x-artifact-dirty-hash"] as const;

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const keyOf = (hash: string, namespace = "") => {
  if (!HASH.test(hash)) throw new RequestError(400, "Invalid artifact hash");
  return PREFIX + namespace + hash.toLowerCase();
};
/** Where a role looks for an artifact, in order; a role writes only to the first. */
const keysOf = (hash: string, role: Role) => role === "box" ? [keyOf(hash, "box/"), keyOf(hash)] : [keyOf(hash)];
async function first<T>(keys: readonly string[], look: (key: string) => Promise<T | null>): Promise<T | null> {
  for (const key of keys) {
    const found = await look(key);
    if (found) return found;
  }
  return null;
}
const equal = (left: ArrayBuffer, right: ArrayBuffer) => {
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i]! ^ b[i]!;
  return difference === 0;
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });
const tokenDigestCache = new Map<string, Promise<ArrayBuffer>>();

function digestToken(value: string, cacheable = false): Promise<ArrayBuffer> {
  if (!cacheable) return crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(value));
  let promise = tokenDigestCache.get(value);
  if (!promise) {
    if (tokenDigestCache.size >= 16) {
      const oldest = tokenDigestCache.keys().next().value;
      if (oldest !== undefined) tokenDigestCache.delete(oldest);
    }
    promise = crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(value));
    tokenDigestCache.set(value, promise);
  }
  return promise;
}

async function authorize(request: Request, env: CacheEnvironment): Promise<Role> {
  if (!TOKEN.test(env.CACHE_READ_TOKEN ?? "") || !TOKEN.test(env.CACHE_WRITE_TOKEN ?? "")
    || env.CACHE_READ_TOKEN === env.CACHE_WRITE_TOKEN) throw new RequestError(503, "Cache credentials are not configured");
  const box = TOKEN.test(env.CACHE_BOX_TOKEN ?? "") && env.CACHE_BOX_TOKEN !== env.CACHE_READ_TOKEN && env.CACHE_BOX_TOKEN !== env.CACHE_WRITE_TOKEN ? env.CACHE_BOX_TOKEN : undefined;
  const token = request.headers.get("Authorization")?.match(/^Bearer ([!-~]{32,512})$/)?.[1];
  if (!token) throw new RequestError(401, "Unauthorized");
  const [provided, read, write, boxed] = await Promise.all([
    digestToken(token),
    digestToken(env.CACHE_READ_TOKEN, true),
    digestToken(env.CACHE_WRITE_TOKEN, true),
    box === undefined ? null : digestToken(box, true),
  ]);
  const mayRead = equal(provided, read), mayWrite = equal(provided, write);
  if (mayWrite) return "write";
  if (mayRead) return "read";
  if (boxed && equal(provided, boxed)) return "box";
  throw new RequestError(401, "Unauthorized");
}

function metadataOf(headers: Headers): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const name of METADATA) {
    const value = headers.get(name);
    if (value === null) continue;
    const valid = name === "x-artifact-duration"
      ? /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value))
      : name === "x-artifact-tag"
      ? value.length <= 600 && /^[A-Za-z0-9+/=_-]*$/.test(value)
      : HASH.test(value);
    if (!valid) throw new RequestError(400, `Invalid ${name}`);
    metadata[name] = value;
  }
  return metadata;
}

function artifactHeaders(artifact: Artifact): Headers {
  const headers = new Headers({ "Content-Type": "application/octet-stream", "Content-Length": String(artifact.size),
    "Cache-Control": "private, no-store", ETag: artifact.httpEtag });
  for (const name of METADATA) {
    const value = artifact.customMetadata?.[name];
    if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

async function upload(request: Request, env: CacheEnvironment, key: string): Promise<Response> {
  const header = request.headers.get("Content-Length");
  if (header === null) throw new RequestError(411, "Content-Length is required");
  if (!/^\d{1,16}$/.test(header) || !Number.isSafeInteger(Number(header))) throw new RequestError(400, "Invalid Content-Length");
  const length = Number(header);
  if (length > MAX_ARTIFACT_BYTES) throw new RequestError(413, "Artifact is too large");
  const options = { httpMetadata: { contentType: "application/octet-stream" }, customMetadata: metadataOf(request.headers) };
  if (!request.body) {
    if (length !== 0) throw new RequestError(400, "Artifact body is missing");
    await env.CACHE_BUCKET.put(key, new Uint8Array(), options);
  } else {
    const stream = new FixedLengthStream(length), abort = new AbortController();
    const stored = env.CACHE_BUCKET.put(key, stream.readable, options);
    const copied = request.body.pipeTo(stream.writable, { signal: abort.signal });
    try {
      await Promise.all([stored, copied]);
    } catch {
      abort.abort();
      await Promise.allSettled([stored, copied]);
      throw new RequestError(503, "Artifact upload did not complete");
    }
  }
  return json({ urls: [request.url] });
}

async function readJson(request: Request): Promise<unknown> {
  if (!request.body) throw new RequestError(400, "JSON body is required");
  const reader = request.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) {
        await reader.cancel();
        throw new RequestError(413, "JSON body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(TEXT_DECODER.decode(bytes)); }
  catch { throw new RequestError(400, "Invalid JSON"); }
}

async function handle(request: Request, env: CacheEnvironment): Promise<Response> {
  const role = await authorize(request, env);
  const url = new URL(request.url), path = url.pathname.replace(/^\/v8(?=\/)/, "");
  if (path === "/artifacts/status" && request.method === "GET") return json({ status: "enabled" });
  if (path === "/artifacts/events" && request.method === "POST") {
    // Analytics are acknowledged without reading, logging, or storing their payload.
    await request.body?.cancel();
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  }
  if (path === "/artifacts" && request.method === "POST") {
    const body = await readJson(request);
    const hashes = body && typeof body === "object" && "hashes" in body ? body.hashes : undefined;
    if (!Array.isArray(hashes) || hashes.length > 100 || hashes.some((hash) => typeof hash !== "string" || !HASH.test(hash)))
      throw new RequestError(400, "Expected at most 100 artifact hashes");
    const result: Record<string, unknown> = {};
    // Sliding concurrency pool caps in-flight storage operations at 10 without wave-barrier stalls.
    let next = 0;
    const worker = async () => {
      while (next < hashes.length) {
        const hash = hashes[next++] as string;
        const artifact = await first(keysOf(hash, role), (key) => env.CACHE_BUCKET.head(key));
        result[hash] = artifact ? { size: artifact.size, taskDurationMs: Number(artifact.customMetadata?.["x-artifact-duration"] ?? 0),
          ...artifact.customMetadata?.["x-artifact-tag"] !== undefined ? { tag: artifact.customMetadata["x-artifact-tag"] } : {} } : null;
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, hashes.length) }, worker));
    return json(result);
  }
  const artifact = path.match(/^\/artifacts\/([^/]+)$/)?.[1];
  if (artifact === undefined) throw new RequestError(404, "Not found");
  const keys = keysOf(artifact, role);
  if (request.method === "PUT") {
    if (role === "read") throw new RequestError(403, "Forbidden");
    return upload(request, env, keys[0]!);
  }
  if (request.method !== "GET" && request.method !== "HEAD") throw new RequestError(405, "Method not allowed");
  const found = request.method === "HEAD" ? await first(keys, (key) => env.CACHE_BUCKET.head(key)) : await first(keys, (key) => env.CACHE_BUCKET.get(key));
  if (!found) throw new RequestError(404, "Artifact not found");
  return new Response("body" in found ? found.body as ReadableStream<Uint8Array> : null, { headers: artifactHeaders(found) });
}

/** One repository's authenticated artifact service; R2 and credentials are Cloudflare bindings. */
export async function fetch(request: Request, env: CacheEnvironment): Promise<Response> {
  let response: Response;
  try { response = await handle(request, env); }
  catch (error) { response = error instanceof RequestError ? json({ error: error.message }, error.status) : json({ error: "Cache storage unavailable" }, 503); }
  return request.method === "HEAD" ? new Response(null, response) : response;
}

export default { fetch };
