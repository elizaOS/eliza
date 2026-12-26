import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";

/** Header checked first for request-scoped namespace isolation. */
export const NAMESPACE_HEADER = "x-vibestack-namespace";

/** Cookie checked as fallback for request-scoped namespace isolation. */
export const NAMESPACE_COOKIE = "vibestack-ns";

/** Default namespace used when neither header nor cookie is present. */
export const DEFAULT_NAMESPACE = "default";

/** Startup configuration shared by stateful loopback HTTP+SSE emulator servers. */
export interface EmulatorOptions {
  readonly port?: number;
  readonly host?: string;
  readonly stateFile?: string;
  readonly defaultNamespace?: string;
  readonly maxBodyBytes?: number;
  readonly maxRequestLog?: number;
  readonly maxNamespaces?: number;
}

/** Running loopback HTTP+SSE emulator server handle with namespace-aware state access. */
export interface RunningEmulator<S> {
  readonly origin: string;
  readonly port: number;
  readonly defaultNamespace: string;
  getState(ns?: string): S;
  setState(next: S, ns?: string): void;
  reset(ns?: string): void;
  listNamespaces(): readonly string[];
  readonly sse: SseHub;
  readonly faults: FaultArmory;
  readonly requests: RequestLog;
  stop(): Promise<void>;
}

/** Armed fault rule returned by `/__control/fault` and matched against non-control requests. */
export interface FaultRule {
  readonly method?: string;
  readonly path: string;
  readonly namespace?: string;
  readonly status?: number;
  readonly retryAfter?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  remaining: number;
  readonly delayMs?: number;
  readonly stall?: boolean;
  readonly dropConnection?: boolean;
}

/** Input accepted by {@link FaultArmory.arm}. */
export type FaultRuleInput = Omit<FaultRule, "remaining"> & { readonly remaining?: number };

/** Recorded wire request held in the emulator's ring buffer for `/__control/requests`. */
export interface RecordedRequest {
  readonly seq: number;
  readonly at: number;
  readonly namespace: string;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** Filter accepted by {@link RequestLog.list}. */
export interface RequestLogFilter {
  readonly path?: string;
  readonly method?: string;
  readonly namespace?: string;
}

/** Parsed incoming HTTP request with unified query + body parameter map. */
export interface ParsedRequest {
  readonly method: string;
  readonly url: URL;
  readonly pathname: string;
  readonly namespace: string;
  readonly explicitNamespace?: string;
  readonly cookies: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBytes: Buffer;
  readonly rawBody: string;
  readonly body: unknown;
  readonly params: Readonly<Record<string, unknown>>;
}

/** Single Server-Sent Event frame dispatched through {@link SseHub}. */
export interface SseEnvelope {
  readonly id?: string;
  readonly event?: string;
  readonly data: unknown;
  readonly channel?: string;
  readonly namespace?: string;
}

interface SseClient {
  readonly res: ServerResponse;
  readonly filter?: (envelope: SseEnvelope) => boolean;
  readonly meta?: Readonly<Record<string, string>>;
}

/** Shared context passed into emulator route and control handlers. */
export interface EmulatorContext<S> {
  readonly namespace: string;
  getState(ns?: string): S;
  setState(next: S, ns?: string): void;
  reset(ns?: string): void;
  listNamespaces(): readonly string[];
  save(): void;
  readonly sse: SseHub;
  readonly faults: FaultArmory;
  readonly requests: RequestLog;
}

/** Emulator server specification consumed by {@link createEmulatorServer}. */
export interface EmulatorServerConfig<S> {
  readonly options?: EmulatorOptions;
  readonly createInitial: (namespace: string) => S;
  readonly serializeState?: (state: S) => unknown;
  readonly deserializeState?: (raw: unknown, namespace: string) => S;
  readonly defaultFaultBody?: (fault: FaultRule) => unknown;
  /** Optional per-route override for CORS `access-control-allow-headers` on `OPTIONS` preflight requests. */
  readonly preflightHeaders?: (pathname: string) => string | undefined;
  readonly onReset?: (
    params: Readonly<Record<string, unknown>>,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
  readonly onControl?: (
    req: ParsedRequest,
    res: ServerResponse,
    ctx: EmulatorContext<S>,
  ) => Promise<boolean> | boolean;
  readonly onRequest: (
    req: ParsedRequest,
    res: ServerResponse,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
  /** Optional HTTP `upgrade` handler (e.g. WebSocket voice/realtime emulators sharing the HTTP/control/fault plane). */
  readonly onUpgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    ctx: EmulatorContext<S>,
  ) => Promise<void> | void;
}

/** Permissive CORS headers allowing browser/Playwright/workerd clients to reach loopback emulators directly. */
export const CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Idempotency-Key, If-Match, X-Vibestack-Namespace, X-Api-Key, b3, traceparent, tracestate",
  "access-control-expose-headers": "Retry-After, Content-Type, ETag, X-Vibestack-Namespace",
};

const DEFAULT_MAX_REQUEST_LOG = 500;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_NAMESPACES = 256;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CRLF_RE = /[\r\n]/;

function sanitizeNamespace(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

function safeNamespaceOrDefault(candidate: string | undefined, defaultNamespace: string): string {
  return sanitizeNamespace(candidate) ?? defaultNamespace;
}

/** Error raised when an incoming HTTP body exceeds the emulator size limit. */
export class PayloadTooLargeError extends Error {
  constructor(limitBytes = DEFAULT_MAX_BODY_BYTES) {
    super(`Request body exceeds maximum size (${limitBytes} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

/** Safe own-property lookup on plain object dictionaries, preventing prototype chain reads. */
export function ownGet<T>(record: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined {
  if (record === undefined || key === undefined) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Evict the oldest keys from a mutable record once its size exceeds `max`. */
export function pruneRecordCap(record: Record<string, unknown>, max: number): void {
  const keys = Object.keys(record);
  if (keys.length <= max) return;
  for (const key of keys.slice(0, keys.length - max)) {
    delete record[key];
  }
}

/** Safe narrow to plain record. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Safe narrow to string. */
export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Safe narrow to finite number (parsing numeric strings from query/form payloads). */
export function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Safe narrow to boolean (parsing `"true"`/`"false"`/`"1"`/`"0"` from query/form payloads). */
export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return undefined;
}

/** Safe narrow to string array. */
export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

/** Safe narrow to finite number array (also accepting a single number). */
export function asNumberArray(value: unknown): number[] | undefined {
  const single = asNumber(value);
  if (single !== undefined) return [single];
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value) {
    const num = asNumber(item);
    if (num !== undefined) out.push(num);
  }
  return out;
}

/** Generate a URL-safe random token with a caller-specified prefix. */
export function randomToken(prefix: string, bytes = 18): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

/** Extract a Bearer token from normalized request headers. */
export function bearerToken(headers: Readonly<Record<string, string>>): string | undefined {
  const auth = ownGet(headers, "authorization");
  if (!auth) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match?.[1];
}

/** Verify an OAuth2 PKCE S256 verifier against its base64url challenge using timing-safe comparison. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const digest = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"), "utf8");
  const expected = Buffer.from(challenge, "utf8");
  if (digest.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(digest, expected);
}

/** Escape special HTML characters for safe rendering in OAuth consent or status pages. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Paginate an array using an opaque base64url offset cursor. */
export function paginateSlice<T>(
  items: readonly T[],
  cursor: string | undefined,
  limit: number,
): { readonly items: readonly T[]; readonly nextCursor: string; readonly hasMore: boolean } {
  const safeLimit = Math.max(1, Math.min(limit, 200));
  let offset = 0;
  if (cursor && cursor.length > 0) {
    const decoded = Number(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Number.isInteger(decoded) && decoded >= 0) offset = decoded;
  }
  const page = items.slice(offset, offset + safeLimit);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < items.length;
  const nextCursor = hasMore ? Buffer.from(String(nextOffset), "utf8").toString("base64url") : "";
  return { items: page, nextCursor, hasMore };
}

/** Parse a `Cookie` header into a safe key-value map. */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const rawValue = part.slice(eq + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

/** Resolve request namespace from `x-vibestack-namespace` header, then `vibestack-ns` cookie, else default. Rejects prototype-polluting keys. */
export function resolveNamespace(
  headers: Readonly<Record<string, string>>,
  cookies: Readonly<Record<string, string>>,
  defaultNamespace = DEFAULT_NAMESPACE,
): { readonly namespace: string; readonly explicit?: string } {
  const safeDefault = sanitizeNamespace(defaultNamespace) ?? DEFAULT_NAMESPACE;
  const fromHeader = sanitizeNamespace(ownGet(headers, NAMESPACE_HEADER));
  if (fromHeader) return { namespace: fromHeader, explicit: fromHeader };
  const fromCookie = sanitizeNamespace(ownGet(cookies, NAMESPACE_COOKIE));
  if (fromCookie) return { namespace: fromCookie, explicit: fromCookie };
  return { namespace: safeDefault };
}

/** Write a JSON response with CORS headers. */
export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

/** Write an HTML response with CORS headers. */
export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "text/html; charset=utf-8",
    ...extraHeaders,
  });
  res.end(html);
}

/** Write an HTTP redirect response (302 by default) with CORS headers. */
export function sendRedirect(
  res: ServerResponse,
  location: string,
  extraHeaders?: Readonly<Record<string, string>>,
  status = 302,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...CORS_HEADERS, location, ...extraHeaders });
  res.end();
}

/** Write raw binary bytes (e.g. PNG, WAV, protobuf) with CORS headers and exact `content-length`. */
export function sendBytes(
  res: ServerResponse,
  status: number,
  data: Uint8Array | Buffer,
  contentType: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": contentType,
    "content-length": String(buf.byteLength),
    ...extraHeaders,
  });
  res.end(buf);
}

/** Format a single SSE envelope into wire frames. */
export function formatSseFrame(envelope: SseEnvelope): string {
  let frame = "";
  if (envelope.id !== undefined) frame += `id: ${envelope.id}\n`;
  if (envelope.event !== undefined) frame += `event: ${envelope.event}\n`;
  const payload = typeof envelope.data === "string" ? envelope.data : JSON.stringify(envelope.data);
  for (const line of payload.split(/\r?\n/)) {
    frame += `data: ${line}\n`;
  }
  frame += "\n";
  return frame;
}

/** Options for {@link sendSseStream}. */
export interface SendSseStreamOptions {
  readonly delayMs?: number;
  readonly doneSentinel?: string | boolean;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

function waitOnResponse(ms: number, res: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve(false);
      return;
    }
    const onClose = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      res.off("close", onClose);
      resolve(!res.writableEnded && !res.destroyed);
    }, ms);
    timer.unref();
    res.once("close", onClose);
  });
}

/** Write a finite Server-Sent Events stream (`text/event-stream`) with optional inter-chunk delay and terminal sentinel. */
export async function sendSseStream(
  res: ServerResponse,
  chunks: Iterable<SseEnvelope> | AsyncIterable<SseEnvelope>,
  options?: SendSseStreamOptions,
): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    ...CORS_HEADERS,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    ...options?.extraHeaders,
  });
  res.flushHeaders();

  const delayMs = options?.delayMs !== undefined && options.delayMs > 0 ? options.delayMs : 0;
  for await (const chunk of chunks) {
    if (res.writableEnded || res.destroyed) return;
    if (delayMs > 0) {
      const alive = await waitOnResponse(delayMs, res);
      if (!alive) return;
    }
    res.write(formatSseFrame(chunk));
  }

  if (res.writableEnded || res.destroyed) return;
  const sentinel =
    options?.doneSentinel === true
      ? "[DONE]"
      : typeof options?.doneSentinel === "string"
        ? options.doneSentinel
        : undefined;
  if (sentinel !== undefined) {
    res.write(formatSseFrame({ data: sentinel }));
  }
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

const WS_ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_WS_MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_WS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/** Options for {@link acceptWebSocket}. */
export interface AcceptWebSocketOptions {
  /** Maximum single WebSocket frame payload size in bytes. Default: 1 MiB. */
  readonly maxFrameBytes?: number;
  /** Maximum buffered unread + fragmented message bytes. Default: 4 MiB. */
  readonly maxBufferBytes?: number;
  /** Optional initial bytes already received during the HTTP upgrade (`head` argument). */
  readonly head?: Buffer;
  /** Optional WebSocket subprotocol echoed in `Sec-WebSocket-Protocol`. */
  readonly protocol?: string;
  /** Optional extra headers included on the `101 Switching Protocols` response. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly onText?: (text: string, ws: EmulatorWebSocket) => void | Promise<void>;
  readonly onBinary?: (data: Buffer, ws: EmulatorWebSocket) => void | Promise<void>;
  readonly onClose?: (code: number, reason: string) => void;
  readonly onError?: (error: Error) => void;
}

/** Server-side RFC 6455 WebSocket handle returned by {@link acceptWebSocket}. */
export interface EmulatorWebSocket {
  sendText(text: string): void;
  sendBinary(data: Uint8Array | Buffer): void;
  ping(payload?: Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  readonly isOpen: boolean;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

const WS_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeWsUtf8(payload: Buffer): string | undefined {
  try {
    return WS_UTF8_DECODER.decode(payload);
  } catch {
    return undefined;
  }
}

function buildWsClosePayload(code?: number, reason?: string): Buffer {
  if (code === undefined) return Buffer.alloc(0);
  const reasonBuf = reason ? Buffer.from(reason, "utf8") : Buffer.alloc(0);
  const out = Buffer.alloc(2 + reasonBuf.byteLength);
  out.writeUInt16BE(code, 0);
  reasonBuf.copy(out, 2);
  return out;
}

/** Complete an RFC 6455 WebSocket server handshake and attach a zero-dep frame codec (FIN, continuation, ping/pong, close, caps). */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  options?: AcceptWebSocketOptions,
): EmulatorWebSocket {
  const rawKey = req.headers["sec-websocket-key"];
  const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
  if (!key || !key.trim()) {
    if (!socket.destroyed) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
    throw new Error("Missing Sec-WebSocket-Key header");
  }

  const accept = createHash("sha1")
    .update(`${key.trim()}${WS_ACCEPT_GUID}`, "ascii")
    .digest("base64");
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (options?.protocol !== undefined) {
    if (CRLF_RE.test(options.protocol)) {
      if (!socket.destroyed) socket.destroy();
      throw new Error("Invalid WebSocket protocol: CR/LF characters are not allowed");
    }
    if (options.protocol) lines.push(`Sec-WebSocket-Protocol: ${options.protocol}`);
  }
  if (options?.extraHeaders) {
    for (const [hKey, hVal] of Object.entries(options.extraHeaders)) {
      if (!hKey.trim() || hKey.includes(":") || CRLF_RE.test(hKey) || CRLF_RE.test(hVal)) {
        if (!socket.destroyed) socket.destroy();
        throw new Error("Invalid WebSocket extraHeaders: CR/LF or invalid header name is not allowed");
      }
      lines.push(`${hKey}: ${hVal}`);
    }
  }
  if ("setNoDelay" in socket && typeof (socket as { setNoDelay?: (noDelay?: boolean) => unknown }).setNoDelay === "function") {
    (socket as { setNoDelay: (noDelay?: boolean) => unknown }).setNoDelay(true);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);

  const maxFrameBytes = Math.max(1, options?.maxFrameBytes ?? DEFAULT_WS_MAX_FRAME_BYTES);
  const maxBufferBytes = Math.max(maxFrameBytes, options?.maxBufferBytes ?? DEFAULT_WS_MAX_BUFFER_BYTES);
  let open = !socket.destroyed;
  let closedNotified = false;
  let pending: Buffer = Buffer.alloc(0);
  let fragmentOpcode: 0x1 | 0x2 | null = null;
  let fragmentChunks: Buffer[] = [];
  let fragmentBytes = 0;

  const notifyClose = (code: number, reason: string): void => {
    open = false;
    if (closedNotified) return;
    closedNotified = true;
    options?.onClose?.(code, reason);
  };

  const writeFrame = (opcode: number, payload: Buffer): void => {
    if (!open || socket.destroyed) return;
    try {
      socket.write(encodeWsFrame(opcode, payload));
    } catch (error) {
      options?.onError?.(error instanceof Error ? error : new Error(String(error)));
      notifyClose(1006, "");
      if (!socket.destroyed) socket.destroy();
    }
  };

  const failClose = (code: number, reason: string): void => {
    if (open && !socket.destroyed) {
      try {
        socket.write(encodeWsFrame(0x8, buildWsClosePayload(code, reason)));
      } catch {
        // ignore write errors while closing
      }
      socket.end();
    }
    notifyClose(code, reason);
  };

  const handle: EmulatorWebSocket = {
    get isOpen(): boolean {
      return open && !socket.destroyed;
    },
    sendText(text: string): void {
      writeFrame(0x1, Buffer.from(text, "utf8"));
    },
    sendBinary(data: Uint8Array | Buffer): void {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      writeFrame(0x2, buf);
    },
    ping(payload?: Uint8Array | Buffer): void {
      const buf =
        payload === undefined
          ? Buffer.alloc(0)
          : Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
      writeFrame(0x9, buf);
    },
    close(code = 1000, reason = ""): void {
      if (!open) return;
      failClose(code, reason);
    },
  };

  const dispatchCallback = (promiseOrVoid: void | Promise<void>): void => {
    if (promiseOrVoid && typeof (promiseOrVoid as Promise<void>).then === "function") {
      void (promiseOrVoid as Promise<void>).catch((error: unknown) => {
        options?.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
  };

  const processData = (chunk: Buffer): void => {
    if (!open || chunk.byteLength === 0) return;
    if (pending.byteLength + chunk.byteLength > maxBufferBytes) {
      failClose(1009, "buffer_limit_exceeded");
      return;
    }
    pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);

    while (open && pending.byteLength >= 2) {
      const first = pending[0]!;
      const second = pending[1]!;
      const fin = (first & 0x80) !== 0;
      if ((first & 0x70) !== 0) {
        failClose(1002, "rsv_bits_unsupported");
        return;
      }
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      if (!masked) {
        failClose(1002, "unmasked_client_frame");
        return;
      }
      const lenCode = second & 0x7f;

      let offset = 2;
      let payloadLen = lenCode;
      if (lenCode === 126) {
        if (pending.byteLength < 4) return;
        payloadLen = pending.readUInt16BE(2);
        offset = 4;
      } else if (lenCode === 127) {
        if (pending.byteLength < 10) return;
        const bigLen = pending.readBigUInt64BE(2);
        if (bigLen > BigInt(maxFrameBytes)) {
          failClose(1009, "frame_too_large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > maxFrameBytes) {
        failClose(1009, "frame_too_large");
        return;
      }
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        failClose(1002, "invalid_control_frame");
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const dataStart = offset + maskBytes;
      const frameEnd = dataStart + payloadLen;
      if (pending.byteLength < frameEnd) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      pending.copy(payload, 0, dataStart, frameEnd);
      if (masked) {
        const m0 = pending[offset]!;
        const m1 = pending[offset + 1]!;
        const m2 = pending[offset + 2]!;
        const m3 = pending[offset + 3]!;
        for (let i = 0; i < payloadLen; i += 1) {
          const maskByte = i % 4 === 0 ? m0 : i % 4 === 1 ? m1 : i % 4 === 2 ? m2 : m3;
          payload[i] = payload[i]! ^ maskByte;
        }
      }
      pending = frameEnd === pending.byteLength ? Buffer.alloc(0) : pending.subarray(frameEnd);

      if (opcode === 0x8) {
        const closeCode = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1005;
        const closeReason = payload.byteLength > 2 ? decodeWsUtf8(payload.subarray(2)) : "";
        if (closeReason === undefined) {
          failClose(1007, "invalid_utf8");
          return;
        }
        failClose(closeCode === 1005 ? 1000 : closeCode, closeReason);
        return;
      }
      if (opcode === 0x9) {
        writeFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragmentOpcode !== null) {
          failClose(1002, "unexpected_data_frame");
          return;
        }
        if (fin) {
          if (opcode === 0x1) {
            const text = decodeWsUtf8(payload);
            if (text === undefined) {
              failClose(1007, "invalid_utf8");
              return;
            }
            dispatchCallback(options?.onText?.(text, handle));
          }
          else dispatchCallback(options?.onBinary?.(payload, handle));
        } else {
          if (payload.byteLength > maxBufferBytes) {
            failClose(1009, "message_too_large");
            return;
          }
          fragmentOpcode = opcode;
          fragmentChunks = [payload];
          fragmentBytes = payload.byteLength;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (fragmentOpcode === null) {
          failClose(1002, "unexpected_continuation");
          return;
        }
        if (fragmentBytes + payload.byteLength > maxBufferBytes) {
          failClose(1009, "message_too_large");
          return;
        }
        fragmentChunks.push(payload);
        fragmentBytes += payload.byteLength;
        if (fin) {
          const full = Buffer.concat(fragmentChunks);
          const resolvedOpcode = fragmentOpcode;
          fragmentOpcode = null;
          fragmentChunks = [];
          fragmentBytes = 0;
          if (resolvedOpcode === 0x1) {
            const text = decodeWsUtf8(full);
            if (text === undefined) {
              failClose(1007, "invalid_utf8");
              return;
            }
            dispatchCallback(options?.onText?.(text, handle));
          }
          else dispatchCallback(options?.onBinary?.(full, handle));
        }
        continue;
      }
      failClose(1002, "unsupported_opcode");
      return;
    }
  };

  socket.on("data", (data: Buffer | string) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    processData(buf);
  });
  socket.once("close", () => notifyClose(1006, ""));
  socket.once("error", (error: Error) => {
    options?.onError?.(error);
    notifyClose(1006, error.message);
  });

  if (options?.head && options.head.byteLength > 0) {
    const initialHead = Buffer.from(options.head);
    queueMicrotask(() => processData(initialHead));
  }

  return handle;
}

/** Fan-out Server-Sent Events hub with optional per-client filters and reconnect replay. */
export class SseHub {
  readonly #clients = new Set<SseClient>();

  get size(): number {
    return this.#clients.size;
  }

  connect(
    res: ServerResponse,
    options?: {
      readonly filter?: (envelope: SseEnvelope) => boolean;
      readonly replay?: readonly SseEnvelope[];
      readonly meta?: Readonly<Record<string, string>>;
      readonly extraHeaders?: Readonly<Record<string, string>>;
    },
  ): void {
    if (res.writableEnded || res.destroyed) return;
    const client: SseClient = { res, filter: options?.filter, meta: options?.meta };
    const cleanup = (): void => {
      this.#clients.delete(client);
    };
    res.on("error", () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
    res.on("close", cleanup);

    try {
      res.writeHead(200, {
        ...CORS_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        ...options?.extraHeaders,
      });
      res.flushHeaders();
      res.write(": connected\n\n");
      if (options?.replay) {
        for (const item of options.replay) {
          if (res.writableEnded || res.destroyed) break;
          if (!options.filter || options.filter(item)) {
            res.write(formatSseFrame(item));
          }
        }
      }
    } catch {
      cleanup();
      if (!res.destroyed) res.destroy();
      return;
    }

    if (res.writableEnded || res.destroyed) return;
    this.#clients.add(client);
  }

  broadcast(envelope: SseEnvelope): void {
    const wire = formatSseFrame(envelope);
    for (const client of [...this.#clients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.#clients.delete(client);
        continue;
      }
      if (!client.filter || client.filter(envelope)) {
        try {
          client.res.write(wire);
        } catch {
          this.#clients.delete(client);
          client.res.destroy();
        }
      }
    }
  }

  closeWhere(predicate: (meta: Readonly<Record<string, string>> | undefined) => boolean): void {
    for (const client of [...this.#clients]) {
      if (!predicate(client.meta)) continue;
      this.#clients.delete(client);
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.end();
        } catch {
          client.res.destroy();
        }
      }
    }
  }

  closeAll(): void {
    for (const client of [...this.#clients]) {
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.end();
        } catch {
          client.res.destroy();
        }
      }
    }
    this.#clients.clear();
  }
}

function matchesPathPrefix(itemPath: string, filterPath: string): boolean {
  if (itemPath === filterPath) return true;
  const prefix = filterPath.endsWith("/") ? filterPath : `${filterPath}/`;
  return itemPath.startsWith(prefix);
}

/** Fixed-capacity ring buffer capturing non-control wire requests. */
export class RequestLog {
  #seq = 0;
  #items: RecordedRequest[] = [];
  #oldest = 0;
  readonly #capacity: number;

  constructor(capacity = DEFAULT_MAX_REQUEST_LOG) {
    this.#capacity = Math.ceil(Math.max(1, capacity));
  }

  get size(): number {
    return this.#items.length;
  }

  record(req: ParsedRequest): RecordedRequest {
    const entry: RecordedRequest = {
      seq: ++this.#seq,
      at: Date.now(),
      namespace: req.namespace,
      method: req.method,
      path: req.pathname,
      query: req.query,
      headers: req.headers,
      body: req.body,
    };
    if (this.#items.length >= this.#capacity) {
      this.#items[this.#oldest] = entry;
      this.#oldest = (this.#oldest + 1) % this.#items.length;
    } else {
      this.#items.push(entry);
    }
    return entry;
  }

  list(filter?: string | RequestLogFilter): readonly RecordedRequest[] {
    if (!filter) return this.#chronological();
    const normalized: RequestLogFilter = typeof filter === "string" ? { path: filter } : filter;
    const upperMethod = normalized.method?.toUpperCase();
    return this.#chronological((item) => {
      if (normalized.namespace && item.namespace !== normalized.namespace) return false;
      if (upperMethod && item.method !== upperMethod) return false;
      if (normalized.path && !matchesPathPrefix(item.path, normalized.path)) return false;
      return true;
    });
  }

  clear(namespace?: string): void {
    this.#items = namespace ? this.#chronological((item) => item.namespace !== namespace) : [];
    this.#oldest = 0;
  }

  #chronological(accept?: (item: RecordedRequest) => boolean): RecordedRequest[] {
    if (!accept && this.#oldest === 0) return this.#items.slice();
    const chronological: RecordedRequest[] = [];
    let index = this.#oldest;
    for (let seen = 0; seen < this.#items.length; seen++) {
      const item = this.#items[index]!;
      if (!accept || accept(item)) chronological.push(item);
      if (++index === this.#items.length) index = 0;
    }
    return chronological;
  }
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

function compilePathGlob(pattern: string): (pathname: string) => boolean {
  if (pattern === "*" || pattern === "**") return () => true;
  if (!pattern.includes("*") && !pattern.includes("?")) return (pathname) => pathname === pattern;
  const compiled = globToRegExp(pattern);
  return (pathname) => compiled.test(pathname);
}

/** Match a request pathname against an exact path or glob pattern (`*` single segment, `**` multi-segment, `?` single char). */
export function matchesPathGlob(pattern: string, pathname: string): boolean {
  return compilePathGlob(pattern)(pathname);
}

class InvalidFaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidFaultError";
  }
}

function validateFaultStatus(status: number | undefined): number | undefined {
  if (status === undefined) return undefined;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new InvalidFaultError(`Invalid fault HTTP status ${String(status)}: expected integer between 100 and 599`);
  }
  return status;
}

function sanitizeHeadersRecord(raw: unknown): Record<string, string> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rec)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_KEYS.has(lower)) continue;
    if (typeof value === "string") {
      out[lower] = value;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

interface CompiledFaultEntry {
  readonly rule: FaultRule;
  readonly matchPath: (pathname: string) => boolean;
}

/** Armed HTTP fault rule registry supporting `429 Retry-After`, `503`, custom headers/bodies, latency `delayMs`, stalls, and connection drops. */
export class FaultArmory {
  readonly #entries: CompiledFaultEntry[] = [];

  arm(rule: FaultRuleInput): FaultRule {
    const remaining = rule.remaining ?? 1;
    const status = validateFaultStatus(rule.status);
    const headers = sanitizeHeadersRecord(rule.headers);
    const normalized: FaultRule = {
      method: rule.method?.toUpperCase(),
      path: rule.path,
      namespace: rule.namespace ? sanitizeNamespace(rule.namespace) : undefined,
      status,
      retryAfter: rule.retryAfter,
      ...(headers ? { headers } : {}),
      body: rule.body,
      remaining: Math.max(0, remaining),
      delayMs: rule.delayMs !== undefined && rule.delayMs > 0 ? rule.delayMs : undefined,
      stall: rule.stall,
      dropConnection: rule.dropConnection,
    };
    if (normalized.remaining > 0) {
      this.#entries.push({ rule: normalized, matchPath: compilePathGlob(normalized.path) });
    }
    return normalized;
  }

  consume(method: string, pathname: string, namespace?: string): FaultRule | undefined {
    const upper = method.toUpperCase();
    for (let index = 0; index < this.#entries.length; index += 1) {
      const entry = this.#entries[index]!;
      const { rule, matchPath } = entry;
      if (rule.remaining <= 0) {
        this.#entries.splice(index, 1);
        index -= 1;
        continue;
      }
      const methodOk = !rule.method || rule.method === upper;
      const namespaceOk = !rule.namespace || rule.namespace === namespace;
      if (methodOk && namespaceOk && matchPath(pathname)) {
        rule.remaining -= 1;
        if (rule.remaining <= 0) this.#entries.splice(index, 1);
        return rule;
      }
    }
    return undefined;
  }

  list(namespace?: string): readonly FaultRule[] {
    const matching = namespace
      ? this.#entries.filter(({ rule }) => !rule.namespace || rule.namespace === namespace)
      : this.#entries;
    return matching.map(({ rule }) => ({ ...rule, ...(rule.headers ? { headers: { ...rule.headers } } : {}) }));
  }

  clear(namespace?: string, options?: { readonly includeUnscoped?: boolean }): void {
    if (!namespace) {
      this.#entries.length = 0;
      return;
    }
    const includeUnscoped = options?.includeUnscoped ?? false;
    for (let i = this.#entries.length - 1; i >= 0; i -= 1) {
      const ruleNs = this.#entries[i]!.rule.namespace;
      if (ruleNs === namespace || (includeUnscoped && ruleNs === undefined)) {
        this.#entries.splice(i, 1);
      }
    }
  }
}

function normalizeHeaders(raw: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_KEYS.has(lower)) continue;
    if (typeof value === "string") out[lower] = value;
    else if (Array.isArray(value)) out[lower] = value.join(", ");
  }
  return out;
}

function stripForbiddenKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripForbiddenKeys(item));
  if (typeof value !== "object" || value === null) return value;
  const clean: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = stripForbiddenKeys(entry);
  }
  return clean;
}

/** Parse a JSON-like string payload heuristically, returning the original string on parse failure. */
export function tryParseJsonHeuristic(
  raw: string,
  options?: { readonly forceJson?: boolean; readonly primitives?: boolean; readonly stripForbidden?: boolean },
): unknown {
  const trimmed = raw.trim();
  const looksJson =
    Boolean(options?.forceJson) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (Boolean(options?.primitives) && (trimmed === "null" || trimmed === "true" || trimmed === "false"));
  if (!looksJson) return raw;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return options?.stripForbidden ? stripForbiddenKeys(parsed) : parsed;
  } catch {
    return raw;
  }
}

function parseRawBody(rawBody: string, contentType: string): unknown {
  if (rawBody.trim() === "") return undefined;
  const lower = contentType.toLowerCase();
  if (lower.includes("application/x-www-form-urlencoded")) {
    const form: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(rawBody)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      form[key] = value;
    }
    return form;
  }
  return tryParseJsonHeuristic(rawBody, {
    forceJson: lower.includes("application/json"),
    stripForbidden: true,
  });
}

/** Read and parse an incoming Node HTTP request into query, body, namespace, cookies, and merged params. */
export async function parseRequest(
  req: IncomingMessage,
  options?: { readonly maxBodyBytes?: number; readonly defaultNamespace?: string },
): Promise<ParsedRequest> {
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const defaultNamespace = options?.defaultNamespace ?? DEFAULT_NAMESPACE;
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    query[key] = value;
  }
  const headers = normalizeHeaders(req.headers);
  const declaredLength = ownGet(headers, "content-length");
  if (declaredLength !== undefined) {
    const parsedLength = Number(declaredLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
      throw new PayloadTooLargeError(maxBodyBytes);
    }
  }
  const cookies = parseCookies(ownGet(headers, "cookie"));
  const { namespace, explicit } = resolveNamespace(headers, cookies, defaultNamespace);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBodyBytes) throw new PayloadTooLargeError(maxBodyBytes);
    chunks.push(buffer);
  }
  const rawBytes = Buffer.concat(chunks);
  const rawBody = rawBytes.toString("utf8");
  const body = parseRawBody(rawBody, ownGet(headers, "content-type") ?? "");
  const bodyRecord = asRecord(body);
  const params: Record<string, unknown> = { ...query };
  if (bodyRecord !== undefined) {
    for (const [key, value] of Object.entries(bodyRecord)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      params[key] = value;
    }
  }
  return {
    method: (req.method ?? "GET").toUpperCase(),
    url,
    pathname: url.pathname,
    namespace,
    explicitNamespace: explicit,
    cookies,
    query,
    headers,
    rawBytes,
    rawBody,
    body,
    params,
  };
}

/** Atomically write JSON to disk using a `0o600` temp file + rename. */
export function saveJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, filePath);
  } catch (cause) {
    fs.rmSync(temp, { force: true });
    throw cause;
  }
}

interface PersistedNamespacesEnvelope {
  readonly __vibestackEmulatorState: 1;
  readonly namespaces: Record<string, unknown>;
}

function isPersistedEnvelope(value: unknown): value is PersistedNamespacesEnvelope {
  const rec = asRecord(value);
  return rec !== undefined && rec.__vibestackEmulatorState === 1 && asRecord(rec.namespaces) !== undefined;
}

function loadNamespacesFromFile<S>(
  stateFile: string | undefined,
  defaultNamespace: string,
  config: EmulatorServerConfig<S>,
): Map<string, S> {
  const map = new Map<string, S>();
  if (!stateFile) {
    map.set(defaultNamespace, config.createInitial(defaultNamespace));
    return map;
  }
  if (fs.existsSync(stateFile)) {
    const parsed: unknown = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (isPersistedEnvelope(parsed)) {
      for (const [ns, raw] of Object.entries(parsed.namespaces)) {
        if (FORBIDDEN_KEYS.has(ns)) continue;
        map.set(ns, config.deserializeState ? config.deserializeState(raw, ns) : (raw as S));
      }
      if (!map.has(defaultNamespace)) {
        map.set(defaultNamespace, config.createInitial(defaultNamespace));
      }
      return map;
    }
    if (asRecord(parsed) === undefined) throw new Error(`Invalid emulator state file: ${stateFile}`);
    map.set(
      defaultNamespace,
      config.deserializeState ? config.deserializeState(parsed, defaultNamespace) : (parsed as S),
    );
    return map;
  }
  map.set(defaultNamespace, config.createInitial(defaultNamespace));
  saveNamespacesToFile(stateFile, map, config.serializeState);
  return map;
}

function saveNamespacesToFile<S>(
  stateFile: string | undefined,
  states: ReadonlyMap<string, S>,
  serializeState?: (state: S) => unknown,
): void {
  if (!stateFile) return;
  const namespaces: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [ns, value] of states) {
    if (FORBIDDEN_KEYS.has(ns)) continue;
    namespaces[ns] = serializeState ? serializeState(value) : value;
  }
  const envelope: PersistedNamespacesEnvelope = {
    __vibestackEmulatorState: 1,
    namespaces,
  };
  saveJsonAtomic(stateFile, envelope);
}

function armFaultsFromParams(
  params: Readonly<Record<string, unknown>>,
  faults: FaultArmory,
  explicitNamespace?: string,
): void {
  if (asBoolean(params.clear) === true) {
    faults.clear(sanitizeNamespace(asString(params.namespace)) ?? explicitNamespace);
    return;
  }
  const rulesRaw = Array.isArray(params.rules) ? params.rules : [params];
  for (const item of rulesRaw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const faultPath = asString(rec.path) ?? "*";
    const delayMs = asNumber(rec.delayMs ?? rec.delay_ms);
    const stall = asBoolean(rec.stall);
    const dropConnection = asBoolean(rec.dropConnection ?? rec.drop_connection);
    let rawStatus: number | undefined;
    if (rec.status !== undefined) {
      const parsedStatus = asNumber(rec.status);
      if (parsedStatus === undefined) {
        throw new InvalidFaultError(`Invalid fault HTTP status ${String(rec.status)}: expected integer between 100 and 599`);
      }
      rawStatus = validateFaultStatus(parsedStatus);
    }
    const status = rawStatus ?? (delayMs === undefined && !stall && !dropConnection ? 503 : undefined);
    const headers = sanitizeHeadersRecord(rec.headers);
    faults.arm({
      method: asString(rec.method),
      path: faultPath,
      namespace: sanitizeNamespace(asString(rec.namespace)) ?? explicitNamespace,
      status,
      retryAfter: asNumber(rec.retryAfter ?? rec.retry_after),
      ...(headers ? { headers } : {}),
      body: rec.body,
      remaining: asNumber(rec.remaining ?? rec.count) ?? 1,
      delayMs,
      stall,
      dropConnection,
    });
  }
}

async function handleSharedControl<S>(
  parsed: ParsedRequest,
  res: ServerResponse,
  config: EmulatorServerConfig<S>,
  ctx: EmulatorContext<S>,
  peekState: (ns?: string) => S,
  resetNamespaceNoSave: (ns?: string) => void,
  resetAllNoSave: () => void,
  snapshotAll: () => Record<string, unknown>,
): Promise<boolean> {
  if (parsed.pathname === "/__control/reset" && parsed.method === "POST") {
    const targetNs = sanitizeNamespace(asString(parsed.params.namespace)) ?? parsed.explicitNamespace;
    if (asBoolean(parsed.params.all) === true) {
      resetAllNoSave();
    } else {
      const scopeNs = targetNs ?? ctx.namespace;
      resetNamespaceNoSave(scopeNs);
    }
    await config.onReset?.(parsed.params, ctx);
    ctx.save();
    sendJson(res, 200, {
      ok: true,
      reset: true,
      namespace: asBoolean(parsed.params.all) ? "*" : (targetNs ?? ctx.namespace),
    });
    return true;
  }
  if (parsed.pathname === "/__control/requests" && parsed.method === "GET") {
    const queryNs = parsed.query.namespace;
    const namespaceFilter =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    const requests = ctx.requests.list({
      path: parsed.query.path,
      method: parsed.query.method,
      namespace: namespaceFilter,
    });
    sendJson(res, 200, { ok: true, requests });
    return true;
  }
  if (parsed.pathname === "/__control/state" && parsed.method === "GET") {
    if (asBoolean(parsed.query.all) === true) {
      sendJson(res, 200, { ok: true, namespaces: snapshotAll() });
      return true;
    }
    const targetNs = sanitizeNamespace(parsed.query.namespace) ?? ctx.namespace;
    const state = peekState(targetNs);
    const snapshot = config.serializeState ? config.serializeState(state) : state;
    sendJson(res, 200, { ok: true, namespace: targetNs, state: snapshot });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "GET") {
    const queryNs = parsed.query.namespace;
    const targetNs =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    sendJson(res, 200, { ok: true, armed: ctx.faults.list(targetNs) });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "POST") {
    try {
      armFaultsFromParams(parsed.params, ctx.faults, parsed.explicitNamespace);
    } catch (error) {
      if (error instanceof InvalidFaultError) {
        sendJson(res, 400, { ok: false, error: "invalid_fault", detail: error.message });
        return true;
      }
      throw error;
    }
    const paramNs = asString(parsed.params.namespace);
    const targetNs =
      paramNs === "*"
        ? undefined
        : (sanitizeNamespace(paramNs) ?? parsed.explicitNamespace);
    sendJson(res, 200, { ok: true, armed: ctx.faults.list(targetNs) });
    return true;
  }
  if (parsed.pathname === "/__control/fault" && parsed.method === "DELETE") {
    const queryNs = parsed.query.namespace ?? asString(parsed.params.namespace);
    const targetNs =
      queryNs === "*"
        ? undefined
        : (sanitizeNamespace(queryNs) ?? parsed.explicitNamespace);
    ctx.faults.clear(targetNs);
    sendJson(res, 200, { ok: true, cleared: true, armed: ctx.faults.list(targetNs) });
    return true;
  }
  if (config.onControl) {
    return await config.onControl(parsed, res, ctx);
  }
  return false;
}

function buildRequestCorsHeaders(incoming: IncomingMessage): Record<string, string> {
  const reqOrigin = incoming.headers.origin;
  if (typeof reqOrigin === "string" && reqOrigin.trim() !== "" && !CRLF_RE.test(reqOrigin)) {
    return {
      "access-control-allow-origin": reqOrigin,
      "access-control-allow-credentials": "true",
      vary: "Origin",
    };
  }
  return {};
}

function buildPreflightHeaders<S>(
  incoming: IncomingMessage,
  config: EmulatorServerConfig<S>,
): Readonly<Record<string, string>> {
  const pathname = new URL(incoming.url ?? "/", "http://127.0.0.1").pathname;
  const customAllowed = config.preflightHeaders?.(pathname);
  const requested = incoming.headers["access-control-request-headers"];
  const allowHeaders =
    typeof customAllowed === "string" && customAllowed.trim() !== ""
      ? customAllowed
      : typeof requested === "string" && requested.trim() !== ""
        ? requested
        : undefined;
  const headers: Record<string, string> = {
    ...CORS_HEADERS,
    ...buildRequestCorsHeaders(incoming),
  };
  if (allowHeaders) {
    headers["access-control-allow-headers"] = allowHeaders;
  }
  return headers;
}

/** Create and start a zero-dep stateful loopback HTTP+SSE emulator server with namespace isolation, fault injection, request log, and `/__control/*` plane. */
export async function createEmulatorServer<S>(config: EmulatorServerConfig<S>): Promise<RunningEmulator<S>> {
  const defaultNamespace = safeNamespaceOrDefault(config.options?.defaultNamespace, DEFAULT_NAMESPACE);
  const stateFile = config.options?.stateFile;
  const maxBodyBytes = config.options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxNamespaces = Math.max(1, Math.floor(config.options?.maxNamespaces ?? DEFAULT_MAX_NAMESPACES));
  const states = loadNamespacesFromFile(stateFile, defaultNamespace, config);
  const sse = new SseHub();
  const faults = new FaultArmory();
  const requests = new RequestLog(config.options?.maxRequestLog ?? DEFAULT_MAX_REQUEST_LOG);
  const pendingTimers = new Set<() => void>();
  let stopped = false;

  const sleepCancellable = (ms: number, res: ServerResponse): Promise<boolean> =>
    new Promise((resolve) => {
      if (stopped || res.destroyed || res.writableEnded) {
        resolve(false);
        return;
      }
      const cancel = (): void => {
        clearTimeout(timer);
        pendingTimers.delete(cancel);
        res.off("close", onClose);
        resolve(false);
      };
      const onClose = (): void => {
        cancel();
      };
      const timer = setTimeout(() => {
        pendingTimers.delete(cancel);
        res.off("close", onClose);
        resolve(!stopped && !res.destroyed && !res.writableEnded);
      }, ms);
      timer.unref();
      pendingTimers.add(cancel);
      res.once("close", onClose);
    });

  const putState = (safeNs: string, value: S): void => {
    if (states.has(safeNs)) {
      states.delete(safeNs);
      states.set(safeNs, value);
      return;
    }
    while (states.size >= maxNamespaces) {
      let victim: string | undefined;
      for (const key of states.keys()) {
        if (key !== defaultNamespace) {
          victim = key;
          break;
        }
      }
      if (victim === undefined) break;
      states.delete(victim);
    }
    states.set(safeNs, value);
  };

  const peekState = (ns?: string): S => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    const existing = states.get(safeNs);
    if (existing !== undefined) return existing;
    return config.createInitial(safeNs);
  };

  const getState = (ns?: string): S => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    const existing = states.get(safeNs);
    if (existing !== undefined) return existing;
    const fresh = config.createInitial(safeNs);
    putState(safeNs, fresh);
    return fresh;
  };

  const setState = (next: S, ns?: string): void => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    putState(safeNs, next);
  };

  const save = (): void => {
    saveNamespacesToFile(stateFile, states, config.serializeState);
  };

  const resetNamespaceNoSave = (ns?: string): void => {
    const safeNs = safeNamespaceOrDefault(ns, defaultNamespace);
    putState(safeNs, config.createInitial(safeNs));
    faults.clear(safeNs, { includeUnscoped: true });
    requests.clear(safeNs);
  };

  const reset = (ns?: string): void => {
    resetNamespaceNoSave(ns);
    save();
  };

  const resetAllNoSave = (): void => {
    states.clear();
    states.set(defaultNamespace, config.createInitial(defaultNamespace));
    faults.clear();
    requests.clear();
  };

  const listNamespaces = (): readonly string[] => [...states.keys()].sort();

  const snapshotAll = (): Record<string, unknown> => {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [ns, value] of states) {
      if (FORBIDDEN_KEYS.has(ns)) continue;
      out[ns] = config.serializeState ? config.serializeState(value) : value;
    }
    return out;
  };

  const makeContext = (namespace: string): EmulatorContext<S> => ({
    namespace,
    getState: (ns = namespace) => getState(ns),
    setState: (next, ns = namespace) => setState(next, ns),
    reset: (ns = namespace) => reset(ns),
    listNamespaces,
    save,
    sse,
    faults,
    requests,
  });

  const upgradeSockets = new Set<Duplex>();

  const server = http.createServer((incoming, outgoing) => {
    void (async () => {
      if ((incoming.method ?? "GET").toUpperCase() === "OPTIONS") {
        outgoing.writeHead(204, buildPreflightHeaders(incoming, config));
        outgoing.end();
        return;
      }
      const parsed = await parseRequest(incoming, { maxBodyBytes, defaultNamespace });
      const ctx = makeContext(parsed.namespace);
      if (parsed.pathname.startsWith("/__control/")) {
        const handled = await handleSharedControl(
          parsed,
          outgoing,
          config,
          ctx,
          peekState,
          resetNamespaceNoSave,
          resetAllNoSave,
          snapshotAll,
        );
        if (!handled) sendJson(outgoing, 404, { ok: false, error: "unknown_control_route" });
        return;
      }
      requests.record(parsed);
      const fault = faults.consume(parsed.method, parsed.pathname, parsed.namespace);
      if (fault) {
        if (fault.delayMs !== undefined && fault.delayMs > 0) {
          const stillAlive = await sleepCancellable(fault.delayMs, outgoing);
          if (!stillAlive) return;
        }
        if (fault.dropConnection) {
          outgoing.socket?.destroy();
          outgoing.destroy();
          return;
        }
        if (fault.stall) return;
        if (fault.status !== undefined) {
          const extra: Record<string, string> = {
            ...buildRequestCorsHeaders(incoming),
            ...(fault.headers ?? {}),
            ...(fault.retryAfter !== undefined ? { "retry-after": String(fault.retryAfter) } : {}),
          };
          const body = fault.body ?? config.defaultFaultBody?.(fault) ?? { ok: false, error: `http_${fault.status}` };
          sendJson(outgoing, fault.status, body, Object.keys(extra).length > 0 ? extra : undefined);
          return;
        }
      }
      if (stopped || outgoing.destroyed || outgoing.writableEnded) return;
      await config.onRequest(parsed, outgoing, ctx);
    })().catch((cause: unknown) => {
      const cors = buildRequestCorsHeaders(incoming);
      if (cause instanceof PayloadTooLargeError) {
        sendJson(outgoing, 413, { ok: false, error: "payload_too_large" }, { ...cors, connection: "close" });
        incoming.resume();
        return;
      }
      sendJson(outgoing, 500, { ok: false, error: "internal_error", detail: String(cause) }, Object.keys(cors).length > 0 ? cors : undefined);
    });
  });

  if (config.onUpgrade) {
    const handleUpgrade = config.onUpgrade;
    server.on("upgrade", (incoming, socket, head) => {
      if (stopped || socket.destroyed) {
        socket.destroy();
        return;
      }
      upgradeSockets.add(socket);
      const cleanup = (): void => {
        upgradeSockets.delete(socket);
      };
      socket.once("close", cleanup);
      socket.once("error", cleanup);
      const headers = normalizeHeaders(incoming.headers);
      const cookies = parseCookies(ownGet(headers, "cookie"));
      const { namespace } = resolveNamespace(headers, cookies, defaultNamespace);
      const ctx = makeContext(namespace);
      void Promise.resolve()
        .then(() => handleUpgrade(incoming, socket, head, ctx))
        .catch(() => {
          cleanup();
          if (!socket.destroyed) socket.destroy();
        });
    });
  }

  const requestedPort = config.options?.port ?? 0;
  const host = config.options?.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://${host}:${port}`;
  return {
    origin,
    port,
    defaultNamespace,
    getState,
    setState,
    reset,
    listNamespaces,
    sse,
    faults,
    requests,
    stop: async () => {
      stopped = true;
      for (const cancel of [...pendingTimers]) cancel();
      pendingTimers.clear();
      sse.closeAll();
      for (const socket of [...upgradeSockets]) {
        if (!socket.destroyed) socket.destroy();
      }
      upgradeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/** Typed HTTP client for an emulator's `/__control/*` plane. */
export interface EmulatorControlClient {
  reset(options?: { readonly namespace?: string; readonly all?: boolean }): Promise<void>;
  requests(filter?: RequestLogFilter): Promise<readonly RecordedRequest[]>;
  state<T = unknown>(options?: { readonly namespace?: string; readonly all?: boolean }): Promise<T>;
  armFault(rule: FaultRuleInput | readonly FaultRuleInput[]): Promise<readonly FaultRule[]>;
  clearFaults(namespace?: string): Promise<readonly FaultRule[]>;
  listFaults(namespace?: string): Promise<readonly FaultRule[]>;
}

/** Create a typed client for `/__control/{reset,requests,state,fault}` on a running emulator server. */
export function createEmulatorControlClient(
  origin: string,
  defaultNamespace?: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): EmulatorControlClient {
  const baseOrigin = origin.replace(/\/+$/, "");

  const callControl = async (
    method: "GET" | "POST" | "DELETE",
    pathname: string,
    options?: {
      readonly body?: unknown;
      readonly namespace?: string;
    },
  ): Promise<Record<string, unknown>> => {
    const headers: Record<string, string> = {};
    const nsHeader = options?.namespace ?? defaultNamespace;
    if (nsHeader && nsHeader !== "*") headers[NAMESPACE_HEADER] = nsHeader;
    if (options?.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetchImpl(`${baseOrigin}${pathname}`, {
      method,
      headers,
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | undefined;
    if (text.trim() !== "") {
      try {
        parsed = asRecord(JSON.parse(text) as unknown);
      } catch {
        parsed = undefined;
      }
    }
    if (!res.ok) {
      const detail = asString(parsed?.detail) ?? asString(parsed?.error) ?? text.slice(0, 200);
      throw new Error(`Emulator control ${method} ${pathname} failed (${res.status}): ${detail}`);
    }
    if (!parsed) {
      throw new Error(`Emulator control ${method} ${pathname} returned non-JSON payload`);
    }
    return parsed;
  };

  return {
    async reset(options?: { readonly namespace?: string; readonly all?: boolean }): Promise<void> {
      const body: Record<string, unknown> = {};
      if (options?.all) body.all = true;
      const targetNs = options?.namespace ?? defaultNamespace;
      if (!options?.all && targetNs) body.namespace = targetNs;
      await callControl("POST", "/__control/reset", { body, namespace: targetNs });
    },

    async requests(filter?: RequestLogFilter): Promise<readonly RecordedRequest[]> {
      const params = new URLSearchParams();
      if (filter?.path) params.set("path", filter.path);
      if (filter?.method) params.set("method", filter.method);
      const ns = filter?.namespace !== undefined ? filter.namespace : defaultNamespace;
      if (ns) params.set("namespace", ns);
      const qs = params.toString();
      const data = await callControl("GET", `/__control/requests${qs ? `?${qs}` : ""}`, { namespace: ns });
      if (!Array.isArray(data.requests)) {
        throw new Error("Emulator control GET /__control/requests returned invalid payload");
      }
      return data.requests as readonly RecordedRequest[];
    },

    async state<T = unknown>(options?: { readonly namespace?: string; readonly all?: boolean }): Promise<T> {
      const params = new URLSearchParams();
      if (options?.all) {
        params.set("all", "true");
        const data = await callControl("GET", `/__control/state?${params.toString()}`);
        return data.namespaces as T;
      }
      const ns = options?.namespace ?? defaultNamespace;
      if (ns) params.set("namespace", ns);
      const qs = params.toString();
      const data = await callControl("GET", `/__control/state${qs ? `?${qs}` : ""}`, { namespace: ns });
      return data.state as T;
    },

    async armFault(rule: FaultRuleInput | readonly FaultRuleInput[]): Promise<readonly FaultRule[]> {
      const body = Array.isArray(rule) ? { rules: rule } : rule;
      const singleNs = !Array.isArray(rule) ? (rule as FaultRuleInput).namespace : undefined;
      const data = await callControl("POST", "/__control/fault", {
        body,
        namespace: singleNs ?? defaultNamespace,
      });
      return Array.isArray(data.armed) ? (data.armed as readonly FaultRule[]) : [];
    },

    async clearFaults(namespace?: string): Promise<readonly FaultRule[]> {
      const ns = namespace !== undefined ? namespace : defaultNamespace;
      const qs = ns ? `?namespace=${encodeURIComponent(ns)}` : "";
      const data = await callControl("DELETE", `/__control/fault${qs}`, { namespace: ns });
      return Array.isArray(data.armed) ? (data.armed as readonly FaultRule[]) : [];
    },

    async listFaults(namespace?: string): Promise<readonly FaultRule[]> {
      const ns = namespace !== undefined ? namespace : defaultNamespace;
      const qs = ns ? `?namespace=${encodeURIComponent(ns)}` : "";
      const data = await callControl("GET", `/__control/fault${qs}`, { namespace: ns });
      return Array.isArray(data.armed) ? (data.armed as readonly FaultRule[]) : [];
    },
  };
}
