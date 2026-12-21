// Turbo's v8 artifact protocol: https://turborepo.dev/api/remote-cache-spec.
// R2 requires a known-length stream: https://developers.cloudflare.com/r2/api/workers/workers-api-reference/.
interface Artifact {
  size: number;
  httpEtag: string;
  customMetadata?: Record<string, string>;
}

interface ArtifactWithBody extends Artifact {
  body: ReadableStream<Uint8Array>;
}

const hasBody = (artifact: Artifact): artifact is ArtifactWithBody => "body" in artifact && artifact.body !== undefined;

export interface CacheBucket {
  get(key: string): Promise<ArtifactWithBody | null>;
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
  /** Optional R2 key prefix (e.g. "org/repo/"); defaults to "lalalune/vibestack/". */
  CACHE_PREFIX?: string;
}

type Role = "read" | "write" | "box";

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeCache {
  match(request: Request | string): Promise<Response | undefined>;
  put(request: Request | string, response: Response): Promise<void>;
  delete(request: Request | string): Promise<boolean>;
}

declare const caches: { readonly default?: EdgeCache } | undefined;

declare const FixedLengthStream: {
  new(length: number): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
};

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_EDGE_CACHE_BYTES = 8 * 1024 * 1024;
const EDGE_CACHE_TTL_SECONDS = 300;
const MAX_JSON_BYTES = 64 * 1024;
const DEFAULT_PREFIX = "lalalune/vibestack/";
const HASH = /^[a-fA-F0-9]{1,128}$/;
const TOKEN = /^[!-~]{32,512}$/;
const METADATA = ["x-artifact-duration", "x-artifact-tag", "x-artifact-sha", "x-artifact-dirty-hash"] as const;

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
export function resolvePrefix(configured?: string): string {
  const trimmed = configured?.trim();
  if (!trimmed) return DEFAULT_PREFIX;
  const normalized = trimmed.replace(/^\/+/, "");
  if (!normalized || /[?#\s\\]/.test(normalized) || normalized.split("/").includes("..")) {
    throw new RequestError(503, "Invalid CACHE_PREFIX configuration");
  }
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}
const keyOf = (hash: string, prefix: string, namespace = "") => {
  if (!HASH.test(hash)) throw new RequestError(400, "Invalid artifact hash");
  return prefix + namespace + hash.toLowerCase();
};
/** Where a role looks for an artifact, in order; a role writes only to the first. */
const keysOf = (hash: string, role: Role, prefix: string) => role === "box" ? [keyOf(hash, prefix, "box/"), keyOf(hash, prefix)] : [keyOf(hash, prefix)];
async function first<T>(keys: readonly string[], look: (key: string) => Promise<T | null>): Promise<T | null> {
  for (const key of keys) {
    const found = await look(key);
    if (found) return found;
  }
  return null;
}
const equal = (left: ArrayBuffer, right: ArrayBuffer) => {
  const a = new Uint8Array(left), b = new Uint8Array(right);
  if (a.length !== b.length) return false;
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
    const created = crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(value));
    promise = created;
    tokenDigestCache.set(value, created);
    void created.catch(() => {
      if (tokenDigestCache.get(value) === created) tokenDigestCache.delete(value);
    });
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

const EDGE_CACHE_ORIGIN = "https://vibestack-cache.internal/";
const edgeCacheOf = (): EdgeCache | undefined => (typeof caches !== "undefined" ? caches?.default : undefined);
const edgeCacheKey = (key: string) => `${EDGE_CACHE_ORIGIN}${key}`;

function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const normalizedTarget = etag.replace(/^W\//, "").trim();
  // Split the list on commas outside quoted entity tags: an opaque tag may
  // itself hold a comma, and "*" may appear beside other candidates.
  const candidates: string[] = [];
  let current = "", quoted = false;
  for (const character of ifNoneMatch) {
    if (character === '"') quoted = !quoted;
    if (character === "," && !quoted) { candidates.push(current); current = ""; }
    else current += character;
  }
  candidates.push(current);
  return candidates.some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || trimmed.replace(/^W\//, "") === normalizedTarget;
  });
}

function clientHeadersFrom(source: Headers): Headers {
  const headers = new Headers(source);
  headers.set("Cache-Control", "private, no-store");
  return headers;
}

function artifactHeaders(artifact: Artifact, cacheControl = "private, no-store"): Headers {
  const headers = new Headers({ "Content-Type": "application/octet-stream", "Content-Length": String(artifact.size),
    "Cache-Control": cacheControl, ETag: artifact.httpEtag });
  for (const name of METADATA) {
    const value = artifact.customMetadata?.[name];
    if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

function createFixedLengthStream(expected: number): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } {
  if (typeof FixedLengthStream === "function") return new FixedLengthStream(expected);
  let seen = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > expected) throw new TypeError(`Expected ${expected} bytes, received more`);
      controller.enqueue(chunk);
    },
    flush() {
      if (seen !== expected) throw new TypeError(`Expected ${expected} bytes, received ${seen}`);
    },
  });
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
    const stream = createFixedLengthStream(length), abort = new AbortController();
    const stored = env.CACHE_BUCKET.put(key, stream.readable, options);
    const copied = request.body.pipeTo(stream.writable, { signal: abort.signal });
    try {
      await Promise.all([stored, copied]);
    } catch (error) {
      abort.abort();
      await Promise.allSettled([stored, copied]);
      if (error instanceof TypeError) {
        throw new RequestError(400, "Artifact body length did not match Content-Length");
      }
      throw new RequestError(503, "Artifact upload did not complete");
    }
  }
  const edge = edgeCacheOf();
  if (edge) {
    try { await edge.delete(edgeCacheKey(key)); } catch { /* best-effort edge invalidation */ }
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

async function handle(request: Request, env: CacheEnvironment, ctx?: ExecutionContextLike): Promise<Response> {
  const role = await authorize(request, env);
  const url = new URL(request.url), path = url.pathname.replace(/^\/v8(?=\/)/, "");
  if (path === "/artifacts/status" && request.method === "GET") return json({ status: "enabled" });
  if (path === "/artifacts/events" && request.method === "POST") {
    // Analytics are acknowledged without reading, logging, or storing their payload.
    await request.body?.cancel();
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  }
  const prefix = resolvePrefix(env.CACHE_PREFIX);
  const edge = edgeCacheOf();
  if (path === "/artifacts" && request.method === "POST") {
    const body = await readJson(request);
    const hashes = body && typeof body === "object" && "hashes" in body ? body.hashes : undefined;
    if (!Array.isArray(hashes) || hashes.length > 100 || hashes.some((hash) => typeof hash !== "string" || !HASH.test(hash)))
      throw new RequestError(400, "Expected at most 100 artifact hashes");
    const uniqueByHash = new Map<string, string[]>();
    for (const hash of hashes as string[]) {
      const normalized = hash.toLowerCase();
      const list = uniqueByHash.get(normalized);
      if (list) list.push(hash);
      else uniqueByHash.set(normalized, [hash]);
    }
    const entries = [...uniqueByHash.entries()];
    const result: Record<string, unknown> = {};
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const [normalized, matchingHashes] = entries[next++]!;
        const info = await first(keysOf(normalized, role, prefix), async (key) => {
          if (edge) {
            try {
              const cached = await edge.match(edgeCacheKey(key));
              if (cached) {
                await cached.body?.cancel();
                const size = Number(cached.headers.get("content-length") ?? 0);
                const duration = Number(cached.headers.get("x-artifact-duration") ?? 0);
                const tag = cached.headers.get("x-artifact-tag") ?? undefined;
                return { size, taskDurationMs: duration, ...(tag !== undefined ? { tag } : {}) };
              }
            } catch { /* fall through to R2 */ }
          }
          const artifact = await env.CACHE_BUCKET.head(key);
          return artifact ? { size: artifact.size, taskDurationMs: Number(artifact.customMetadata?.["x-artifact-duration"] ?? 0),
            ...artifact.customMetadata?.["x-artifact-tag"] !== undefined ? { tag: artifact.customMetadata["x-artifact-tag"] } : {} } : null;
        });
        for (const hash of matchingHashes) result[hash] = info;
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, entries.length) }, worker));
    return json(result);
  }
  const artifact = path.match(/^\/artifacts\/([^/]+)$/)?.[1];
  if (artifact === undefined) throw new RequestError(404, "Not found");
  const keys = keysOf(artifact, role, prefix);
  if (request.method === "PUT") {
    if (role === "read") throw new RequestError(403, "Forbidden");
    return upload(request, env, keys[0]!);
  }
  if (request.method !== "GET" && request.method !== "HEAD") throw new RequestError(405, "Method not allowed");
  const ifNoneMatch = request.headers.get("If-None-Match");
  for (const key of keys) {
    if (edge) {
      try {
        const cached = await edge.match(edgeCacheKey(key));
        if (cached) {
          if (etagMatches(ifNoneMatch, cached.headers.get("ETag"))) {
            await cached.body?.cancel();
            return new Response(null, { status: 304, headers: clientHeadersFrom(cached.headers) });
          }
          if (request.method === "HEAD") {
            await cached.body?.cancel();
            return new Response(null, { status: 200, headers: clientHeadersFrom(cached.headers) });
          }
          return new Response(cached.body, { status: 200, headers: clientHeadersFrom(cached.headers) });
        }
      } catch { /* fall through to R2 */ }
    }
    const found = request.method === "HEAD" ? await env.CACHE_BUCKET.head(key) : await env.CACHE_BUCKET.get(key);
    if (!found) continue;
    if (etagMatches(ifNoneMatch, found.httpEtag)) {
      if (hasBody(found)) await found.body.cancel();
      return new Response(null, { status: 304, headers: artifactHeaders(found) });
    }
    if (request.method === "HEAD" || !hasBody(found)) {
      return new Response(null, { headers: artifactHeaders(found) });
    }
    if (edge && found.size <= MAX_EDGE_CACHE_BYTES) {
      const [clientStream, cacheStream] = found.body.tee();
      const cachePut = edge
        .put(edgeCacheKey(key), new Response(cacheStream, { status: 200, headers: artifactHeaders(found, `public, max-age=${EDGE_CACHE_TTL_SECONDS}`) }))
        .catch(() => undefined);
      if (ctx) ctx.waitUntil(cachePut);
      else void cachePut;
      return new Response(clientStream, { headers: artifactHeaders(found) });
    }
    return new Response(found.body, { headers: artifactHeaders(found) });
  }
  throw new RequestError(404, "Artifact not found");
}

/** One repository's authenticated artifact service; R2 and credentials are Cloudflare bindings. */
export async function fetch(request: Request, env: CacheEnvironment, ctx?: ExecutionContextLike): Promise<Response> {
  let response: Response;
  try { response = await handle(request, env, ctx); }
  catch (error) { response = error instanceof RequestError ? json({ error: error.message }, error.status) : json({ error: "Cache storage unavailable" }, 503); }
  if (request.method === "HEAD") {
    await response.body?.cancel();
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  return response;
}

export default { fetch };
