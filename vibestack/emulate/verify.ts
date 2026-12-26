import { createHash } from "node:crypto";
import {
  assertNoSecrets,
  findSecrets,
  isResponseShapeLike,
  isSecretHeaderName,
  isSecretKeyName,
  isShapeNodeLike,
  REDACTED,
  redactHeaders,
  redactPayload,
  redactStringSecrets,
  redactUrl,
  SecretLeakError,
  type SecretMatch,
} from "../redact.ts";
import { saveJsonAtomic, tryParseJsonHeuristic } from "./server.ts";

// ---------------------------------------------------------------------------
// 1. Strict secret redaction & refusal (re-exported from canonical ../redact.ts)
// ---------------------------------------------------------------------------

export {
  assertNoSecrets,
  findSecrets,
  isSecretHeaderName,
  isSecretKeyName,
  REDACTED,
  redactHeaders,
  redactPayload,
  redactStringSecrets,
  redactUrl,
  SecretLeakError,
  type SecretMatch,
};

// ---------------------------------------------------------------------------
// 2. Canonicalized shape extraction & diffing
// ---------------------------------------------------------------------------

/** Volatile value class normalized away during shape comparison. */
export type VolatileKind = "uuid" | "iso-date" | "unix-timestamp" | "request-id" | "nonce" | "signature";

/** Canonical structural JSON type representation. */
export type ShapeNode =
  | { readonly kind: "null" }
  | { readonly kind: "boolean" }
  | { readonly kind: "number"; readonly volatile?: "unix-timestamp" }
  | { readonly kind: "string"; readonly volatile?: VolatileKind }
  | { readonly kind: "array"; readonly item: ShapeNode; readonly empty?: boolean }
  | { readonly kind: "object"; readonly fields: Readonly<Record<string, ShapeNode>> }
  | { readonly kind: "union"; readonly variants: readonly ShapeNode[] }
  | { readonly kind: "unknown" };

/** Structural HTTP response contract shape. */
export interface ResponseShape {
  readonly status: number;
  readonly contentType: string;
  readonly body: ShapeNode;
}

/** Options controlling {@link extractShape}. */
export interface ExtractShapeOptions {
  readonly ignoreKeys?: readonly string[];
  /** Strip default transport-level volatile keys (`request_id`, `nonce`, `signature`, `trace_id`, etc.). Default: true. */
  readonly stripVolatileKeys?: boolean;
}

/** Options controlling {@link diffShapes}. */
export interface DiffShapesOptions extends ExtractShapeOptions {
  /** Allow actual object to contain extra keys absent in expected. Default: false. */
  readonly allowExtraKeys?: boolean;
  /** Compare only media type (`application/json`) ignoring parameters like `; charset=utf-8`. Default: true. */
  readonly ignoreContentTypeParams?: boolean;
}

/** Single structural contract mismatch reported by {@link diffShapes}. */
export interface ShapeDiffIssue {
  readonly path: string;
  readonly kind:
    | "status"
    | "content-type"
    | "missing-key"
    | "extra-key"
    | "type-mismatch"
    | "nullability-mismatch";
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
}

/** Outcome returned by {@link diffShapes}. */
export interface ShapeDiffResult {
  readonly ok: boolean;
  readonly issues: readonly ShapeDiffIssue[];
}

const DEFAULT_VOLATILE_KEYS = new Set([
  "request_id",
  "requestid",
  "req_id",
  "reqid",
  "x-request-id",
  "trace_id",
  "traceid",
  "nonce",
  "signature",
  "sig",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

function isIsoDateString(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day < 1 || day > daysInMonth) return false;
  const offset = m[7]!;
  if (offset !== "Z") {
    const digits = offset.slice(1).replace(":", "");
    if (Number(digits.slice(0, 2)) > 14 || Number(digits.slice(2)) > 59) return false;
  }
  return true;
}
const REQUEST_ID_RE = /^(?:req|chatcmpl|cmpl|msg|evt|run|call|resp|tr|trace)[_-][A-Za-z0-9_-]{6,}$/;

function classifyVolatileString(value: string, key?: string): VolatileKind | undefined {
  if (UUID_RE.test(value)) return "uuid";
  if (isIsoDateString(value)) return "iso-date";
  if (REQUEST_ID_RE.test(value)) return "request-id";
  const lowerKey = key?.toLowerCase();
  if (lowerKey === "nonce") return "nonce";
  if (lowerKey === "signature" || lowerKey === "sig") return "signature";
  return undefined;
}

function isUnixTimestamp(value: number, key?: string): boolean {
  if (!Number.isInteger(value)) return false;
  const looksLikeSec = value >= 1_000_000_000 && value <= 9_999_999_999;
  const looksLikeMs = value >= 1_000_000_000_000 && value <= 9_999_999_999_999;
  if (!looksLikeSec && !looksLikeMs) return false;
  if (!key) return true;
  const lower = key.toLowerCase();
  return (
    lower.includes("time") ||
    lower.includes("created") ||
    lower.includes("updated") ||
    lower.includes("expir") ||
    lower.includes("at") ||
    lower === "ts" ||
    lower === "iat" ||
    lower === "exp" ||
    lower === "nbf" ||
    looksLikeMs
  );
}

function shapeSignature(node: ShapeNode): string {
  switch (node.kind) {
    case "null":
    case "boolean":
    case "number":
    case "string":
    case "unknown":
      return node.kind;
    case "array":
      return `array<${shapeSignature(node.item)}>`;
    case "object": {
      const entries = Object.keys(node.fields)
        .sort()
        .map((k) => `${k}:${shapeSignature(node.fields[k]!)}`);
      return `{${entries.join(",")}}`;
    }
    case "union":
      return node.variants.map(shapeSignature).sort().join("|");
  }
}

function mergeShapes(a: ShapeNode, b: ShapeNode): ShapeNode {
  if (a.kind === "unknown") return b;
  if (b.kind === "unknown") return a;
  if (a.kind === b.kind) {
    if (a.kind === "null" || a.kind === "boolean") return a;
    if (a.kind === "number" && b.kind === "number") {
      return a.volatile === b.volatile ? a : { kind: "number" };
    }
    if (a.kind === "string" && b.kind === "string") {
      return a.volatile === b.volatile ? a : { kind: "string" };
    }
    if (a.kind === "array" && b.kind === "array") {
      if (a.empty) return b;
      if (b.empty) return a;
      return { kind: "array", item: mergeShapes(a.item, b.item) };
    }
    if (a.kind === "object" && b.kind === "object") {
      const fields: Record<string, ShapeNode> = {};
      const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
      for (const key of [...keys].sort()) {
        const left = a.fields[key];
        const right = b.fields[key];
        if (left && right) fields[key] = mergeShapes(left, right);
        else if (left) fields[key] = mergeShapes(left, { kind: "null" });
        else if (right) fields[key] = mergeShapes({ kind: "null" }, right);
      }
      return { kind: "object", fields };
    }
  }
  const flat: ShapeNode[] = [];
  const push = (node: ShapeNode): void => {
    if (node.kind === "union") {
      for (const v of node.variants) push(v);
      return;
    }
    const sig = shapeSignature(node);
    if (!flat.some((existing) => shapeSignature(existing) === sig)) flat.push(node);
  };
  push(a);
  push(b);
  return flat.length === 1 ? flat[0]! : { kind: "union", variants: flat };
}

/** Extract a canonical structural JSON shape, normalizing volatile values and stripping ignored keys. */
export function extractShape(value: unknown, options?: ExtractShapeOptions): ShapeNode {
  const ignore = new Set((options?.ignoreKeys ?? []).map((k) => k.toLowerCase()));
  const stripVolatileKeys = options?.stripVolatileKeys ?? true;

  const visit = (val: unknown, key?: string): ShapeNode => {
    if (val === null || val === undefined) return { kind: "null" };
    if (typeof val === "boolean") return { kind: "boolean" };
    if (typeof val === "number") {
      return isUnixTimestamp(val, key) ? { kind: "number", volatile: "unix-timestamp" } : { kind: "number" };
    }
    if (typeof val === "string") {
      const volatile = classifyVolatileString(val, key);
      return volatile ? { kind: "string", volatile } : { kind: "string" };
    }
    if (Array.isArray(val)) {
      if (val.length === 0) return { kind: "array", item: { kind: "unknown" }, empty: true };
      let merged: ShapeNode = visit(val[0]);
      for (let i = 1; i < val.length; i += 1) {
        merged = mergeShapes(merged, visit(val[i]));
      }
      return { kind: "array", item: merged };
    }
    if (typeof val === "object") {
      const fields: Record<string, ShapeNode> = {};
      for (const fieldKey of Object.keys(val as Record<string, unknown>).sort()) {
        const lower = fieldKey.toLowerCase();
        if (ignore.has(lower)) continue;
        if (stripVolatileKeys && DEFAULT_VOLATILE_KEYS.has(lower)) continue;
        fields[fieldKey] = visit((val as Record<string, unknown>)[fieldKey], fieldKey);
      }
      return { kind: "object", fields };
    }
    return { kind: "unknown" };
  };

  return visit(value);
}

/** Normalize a `content-type` header to its media type (e.g. `application/json`). */
export function normalizeContentType(contentType: string): string {
  return contentType.split(";")[0]!.trim().toLowerCase();
}

function isShapeNode(value: unknown): value is ShapeNode {
  return isShapeNodeLike(value);
}

function isResponseShape(value: unknown): value is ResponseShape {
  return isResponseShapeLike(value);
}

function describeShape(node: ShapeNode): string {
  switch (node.kind) {
    case "null":
    case "boolean":
    case "number":
    case "string":
    case "unknown":
      return node.kind;
    case "array":
      return node.empty ? "array<empty>" : `array<${describeShape(node.item)}>`;
    case "object":
      return `object{${Object.keys(node.fields).sort().join(", ")}}`;
    case "union":
      return node.variants.map(describeShape).join(" | ");
  }
}

function stripIgnoredFromNode(node: ShapeNode, ignore: ReadonlySet<string>, stripVolatileKeys: boolean): ShapeNode {
  if (node.kind === "object") {
    const fields: Record<string, ShapeNode> = {};
    for (const [k, v] of Object.entries(node.fields)) {
      const lower = k.toLowerCase();
      if (ignore.has(lower)) continue;
      if (stripVolatileKeys && DEFAULT_VOLATILE_KEYS.has(lower)) continue;
      fields[k] = stripIgnoredFromNode(v, ignore, stripVolatileKeys);
    }
    return { kind: "object", fields };
  }
  if (node.kind === "array") {
    return { ...node, item: stripIgnoredFromNode(node.item, ignore, stripVolatileKeys) };
  }
  if (node.kind === "union") {
    return { kind: "union", variants: node.variants.map((v) => stripIgnoredFromNode(v, ignore, stripVolatileKeys)) };
  }
  return node;
}

function isNullableShape(node: ShapeNode): boolean {
  return node.kind === "null" || (node.kind === "union" && node.variants.some((v) => v.kind === "null"));
}

function diffNodes(
  expected: ShapeNode,
  actual: ShapeNode,
  path: string,
  issues: ShapeDiffIssue[],
  allowExtraKeys: boolean,
): void {
  if (expected.kind === "unknown" || actual.kind === "unknown") return;

  if (expected.kind === "union") {
    const actualVariants = actual.kind === "union" ? actual.variants : [actual];
    const allSatisfied = actualVariants.every((av) =>
      expected.variants.some((ev) => {
        const probe: ShapeDiffIssue[] = [];
        diffNodes(ev, av, path, probe, allowExtraKeys);
        return probe.length === 0;
      }),
    );
    if (!allSatisfied) {
      const isNullability = actual.kind === "null" || expected.variants.some((v) => v.kind === "null");
      issues.push({
        path,
        kind: isNullability ? "nullability-mismatch" : "type-mismatch",
        expected: describeShape(expected),
        actual: describeShape(actual),
        message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
      });
    }
    return;
  }

  if (actual.kind === "union") {
    const hasNull = actual.variants.some((v) => v.kind === "null");
    issues.push({
      path,
      kind: hasNull ? "nullability-mismatch" : "type-mismatch",
      expected: describeShape(expected),
      actual: describeShape(actual),
      message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
    });
    return;
  }

  if (expected.kind !== actual.kind) {
    const isNullability = expected.kind === "null" || actual.kind === "null";
    issues.push({
      path,
      kind: isNullability ? "nullability-mismatch" : "type-mismatch",
      expected: describeShape(expected),
      actual: describeShape(actual),
      message: `${path}: expected ${describeShape(expected)}, got ${describeShape(actual)}`,
    });
    return;
  }

  if (expected.kind === "array" && actual.kind === "array") {
    if (expected.empty || actual.empty) return;
    const itemIssues: ShapeDiffIssue[] = [];
    diffNodes(expected.item, actual.item, `${path}[]`, itemIssues, allowExtraKeys);
    for (const issue of itemIssues) {
      issues.push(issue);
    }
    return;
  }

  if (expected.kind === "object" && actual.kind === "object") {
    for (const key of Object.keys(expected.fields).sort()) {
      const childPath = `${path}.${key}`;
      const expectedField = expected.fields[key]!;
      if (!Object.hasOwn(actual.fields, key)) {
        if (isNullableShape(expectedField)) continue;
        issues.push({
          path: childPath,
          kind: "missing-key",
          expected: describeShape(expectedField),
          actual: "<missing>",
          message: `${childPath}: missing required key (expected ${describeShape(expectedField)})`,
        });
        continue;
      }
      diffNodes(expectedField, actual.fields[key]!, childPath, issues, allowExtraKeys);
    }
    if (!allowExtraKeys) {
      for (const key of Object.keys(actual.fields).sort()) {
        if (!Object.hasOwn(expected.fields, key)) {
          const childPath = `${path}.${key}`;
          issues.push({
            path: childPath,
            kind: "extra-key",
            expected: "<absent>",
            actual: describeShape(actual.fields[key]!),
            message: `${childPath}: unexpected extra key (${describeShape(actual.fields[key]!)})`,
          });
        }
      }
    }
  }
}

/**
 * Compare two HTTP {@link ResponseShape} envelopes, two {@link ShapeNode} trees, or two raw JSON payloads.
 * Strips volatile fields and reports status, content-type, missing/extra keys, nullability, and array item mismatches.
 */
export function diffShapes(
  expected: ResponseShape | ShapeNode | unknown,
  actual: ResponseShape | ShapeNode | unknown,
  options?: DiffShapesOptions,
): ShapeDiffResult {
  const issues: ShapeDiffIssue[] = [];
  const allowExtraKeys = options?.allowExtraKeys ?? false;
  const ignore = new Set((options?.ignoreKeys ?? []).map((k) => k.toLowerCase()));
  const stripVolatileKeys = options?.stripVolatileKeys ?? true;
  const ignoreContentTypeParams = options?.ignoreContentTypeParams ?? true;

  if (isResponseShape(expected) && isResponseShape(actual)) {
    if (expected.status !== actual.status) {
      issues.push({
        path: "$.status",
        kind: "status",
        expected: String(expected.status),
        actual: String(actual.status),
        message: `$.status: expected HTTP ${expected.status}, got HTTP ${actual.status}`,
      });
    }
    const expCt = ignoreContentTypeParams ? normalizeContentType(expected.contentType) : expected.contentType.trim().toLowerCase();
    const actCt = ignoreContentTypeParams ? normalizeContentType(actual.contentType) : actual.contentType.trim().toLowerCase();
    if (expCt !== actCt) {
      issues.push({
        path: "$.contentType",
        kind: "content-type",
        expected: expCt,
        actual: actCt,
        message: `$.contentType: expected "${expCt}", got "${actCt}"`,
      });
    }
    const expBody = stripIgnoredFromNode(expected.body, ignore, stripVolatileKeys);
    const actBody = stripIgnoredFromNode(actual.body, ignore, stripVolatileKeys);
    diffNodes(expBody, actBody, "$.body", issues, allowExtraKeys);
    return { ok: issues.length === 0, issues };
  }

  const expNode = isShapeNode(expected)
    ? stripIgnoredFromNode(expected, ignore, stripVolatileKeys)
    : extractShape(expected, options);
  const actNode = isShapeNode(actual)
    ? stripIgnoredFromNode(actual, ignore, stripVolatileKeys)
    : extractShape(actual, options);
  diffNodes(expNode, actNode, "$", issues, allowExtraKeys);
  return { ok: issues.length === 0, issues };
}

// ---------------------------------------------------------------------------
// 3. Opt-in real-API HTTP capture & emulator parity verification
// ---------------------------------------------------------------------------

/** Structured binary body summary emitted when capturing binary media types (`image/*`, `audio/*`, `video/*`, etc.). */
export interface BinaryBodyCapture {
  readonly kind: "binary";
  readonly contentType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

/** Single parsed Server-Sent Event frame emitted when capturing `text/event-stream` responses. */
export interface ParsedSseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: unknown;
}

/** Options for {@link captureExchange}. */
export interface CaptureExchangeOptions {
  readonly method?: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly extractOptions?: ExtractShapeOptions;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

/** Redacted HTTP request/response contract artifact produced by {@link captureExchange}. */
export interface CapturedExchange {
  readonly version: 1;
  readonly capturedAt: string;
  readonly request: {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body?: unknown;
  };
  readonly response: {
    readonly status: number;
    readonly contentType: string;
    readonly headers: Record<string, string>;
    readonly body?: unknown;
  };
  readonly shape: ResponseShape;
}

/** Validate a parsed JSON value conforms to {@link CapturedExchange} before parity verification. */
export function validateCapturedExchange(raw: unknown, source = "capture"): CapturedExchange {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid capture file (${source}): expected JSON object`);
  }
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) {
    throw new Error(`Invalid capture file (${source}): unsupported version ${String(rec.version)}`);
  }
  const req = rec.request;
  if (typeof req !== "object" || req === null || Array.isArray(req)) {
    throw new Error(`Invalid capture file (${source}): missing request object`);
  }
  const reqRec = req as Record<string, unknown>;
  if (typeof reqRec.method !== "string" || !reqRec.method.trim()) {
    throw new Error(`Invalid capture file (${source}): request.method must be a non-empty string`);
  }
  if (typeof reqRec.url !== "string" || !reqRec.url.trim()) {
    throw new Error(`Invalid capture file (${source}): request.url must be a non-empty string`);
  }
  if (!isResponseShape(rec.shape)) {
    throw new Error(`Invalid capture file (${source}): missing or malformed response shape`);
  }
  return raw as CapturedExchange;
}

function isBinaryMediaType(media: string): boolean {
  return (
    media.startsWith("image/") ||
    media.startsWith("audio/") ||
    media.startsWith("video/") ||
    media === "application/octet-stream" ||
    media === "application/pdf"
  );
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function parseSseDataValue(rawData: string): unknown {
  if (rawData === "[DONE]") return "[DONE]";
  if (rawData.trim() === "") return "";
  return tryParseJsonHeuristic(rawData, { primitives: true });
}

/** Parse a `text/event-stream` wire body into structured frames with JSON-decoded `data` payloads. */
export function parseSseStream(text: string): readonly ParsedSseFrame[] {
  const frames: ParsedSseFrame[] = [];
  let currentId: string | undefined;
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length === 0 && currentEvent === undefined && currentId === undefined) return;
    const rawData = dataLines.join("\n");
    frames.push({
      ...(currentId !== undefined ? { id: currentId } : {}),
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: parseSseDataValue(rawData),
    });
    currentId = undefined;
    currentEvent = undefined;
    dataLines = [];
  };

  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === "") {
      flush();
      continue;
    }
    if (rawLine.startsWith(":")) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? "" : rawLine.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") currentEvent = value;
    else if (field === "id") currentId = value;
  }
  flush();
  return frames;
}

function serializeRequestBody(body: unknown, headers: Record<string, string>): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
  if (!hasContentType) headers["content-type"] = "application/json";
  return JSON.stringify(body);
}

async function readBoundedBytes(res: Response, maxBodyBytes: number): Promise<Buffer> {
  const declaredHeader = res.headers.get("content-length");
  if (declaredHeader !== null && declaredHeader.trim() !== "") {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(`Response body exceeds maximum size (${maxBodyBytes} bytes)`);
    }
  }
  if (!res.body) {
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > maxBodyBytes) {
      throw new Error(`Response body exceeds maximum size (${maxBodyBytes} bytes)`);
    }
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Response body exceeds maximum size (${maxBodyBytes} bytes)`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function parseFetchBody(
  res: Response,
  maxBodyBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<{ readonly contentType: string; readonly body: unknown }> {
  const contentType = res.headers.get("content-type") ?? "";
  const media = normalizeContentType(contentType);
  const bytes = await readBoundedBytes(res, maxBodyBytes);
  if (isBinaryMediaType(media)) {
    const summary: BinaryBodyCapture = {
      kind: "binary",
      contentType: media,
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    return { contentType, body: summary };
  }
  const text = bytes.toString("utf8");
  if (media === "text/event-stream") {
    return { contentType, body: parseSseStream(text) };
  }
  if (text.trim() === "") return { contentType, body: null };
  return { contentType, body: tryParseJsonHeuristic(text, { forceJson: media.includes("json") }) };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** Perform an opt-in live HTTP request, redact all secrets, verify zero leaks, and return the captured exchange + shape. */
export async function captureExchange(options: CaptureExchangeOptions): Promise<CapturedExchange> {
  const method = (options.method ?? "GET").toUpperCase();
  const outboundHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  const wireBody = method === "GET" || method === "HEAD" ? undefined : serializeRequestBody(options.body, outboundHeaders);
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);

  const res = await doFetch(options.url, {
    method,
    headers: outboundHeaders,
    body: wireBody,
    signal,
  });

  const { contentType, body: rawResponseBody } = await parseFetchBody(
    res,
    options.maxBodyBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  );
  const shape: ResponseShape = {
    status: res.status,
    contentType: normalizeContentType(contentType),
    body: extractShape(rawResponseBody, options.extractOptions),
  };
  const redactedResponseBody = redactPayload(rawResponseBody);

  const exchange: CapturedExchange = {
    version: 1,
    capturedAt: new Date().toISOString(),
    request: {
      method,
      url: redactUrl(options.url),
      headers: redactHeaders(outboundHeaders),
      ...(options.body !== undefined ? { body: redactPayload(options.body) } : {}),
    },
    response: {
      status: res.status,
      contentType,
      headers: redactHeaders(headersToRecord(res.headers)),
      body: redactedResponseBody,
    },
    shape,
  };

  assertNoSecrets(exchange, "captureExchange");
  return exchange;
}

/** Persist a {@link CapturedExchange} atomically after verifying zero unredacted secrets exist. */
export function saveCapture(filePath: string, capture: CapturedExchange): void {
  assertNoSecrets(capture, filePath);
  saveJsonAtomic(filePath, capture);
}

/** Options for {@link verifyEmulatorParity}. */
export interface VerifyEmulatorParityOptions {
  readonly realCapture: CapturedExchange;
  readonly emulatorOrigin: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly diffOptions?: DiffShapesOptions;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

/** Result of comparing a local emulator response against a captured real-API exchange. */
export interface ParityVerificationResult {
  readonly ok: boolean;
  readonly verifiedAt: string;
  readonly emulatorUrl: string;
  readonly method: string;
  readonly expectedShape: ResponseShape;
  readonly actualShape: ResponseShape;
  readonly issues: readonly ShapeDiffIssue[];
}

/** Hit a local emulator endpoint and diff its response shape against a redacted real-API capture. */
export async function verifyEmulatorParity(
  options: VerifyEmulatorParityOptions,
): Promise<ParityVerificationResult> {
  const method = (options.method ?? options.realCapture.request.method ?? "GET").toUpperCase();
  const normalizedOrigin = options.emulatorOrigin.replace(/\/+$/, "");
  const normalizedPath = options.path.startsWith("/") ? options.path : `/${options.path}`;
  const emulatorUrl = `${normalizedOrigin}${normalizedPath}`;
  const outboundHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  const payload = options.body !== undefined ? options.body : options.realCapture.request.body;
  const wireBody = method === "GET" || method === "HEAD" ? undefined : serializeRequestBody(payload, outboundHeaders);
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS);

  const res = await doFetch(emulatorUrl, {
    method,
    headers: outboundHeaders,
    body: wireBody,
    signal,
  });

  const { contentType, body: parsedBody } = await parseFetchBody(
    res,
    options.maxBodyBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  );
  const actualShape: ResponseShape = {
    status: res.status,
    contentType: normalizeContentType(contentType),
    body: extractShape(parsedBody, options.diffOptions),
  };

  const diff = diffShapes(options.realCapture.shape, actualShape, options.diffOptions);
  return {
    ok: diff.ok,
    verifiedAt: new Date().toISOString(),
    emulatorUrl,
    method,
    expectedShape: options.realCapture.shape,
    actualShape,
    issues: diff.issues,
  };
}
