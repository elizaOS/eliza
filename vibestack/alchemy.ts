import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Effect } from "effect/Effect";
import type { Layer } from "effect/Layer";

export type StageTarget =
  | { readonly kind: "dev"; readonly stage: `dev_${string}`; readonly user: string; readonly worktree: string }
  | { readonly kind: "test"; readonly stage: `test_${string}`; readonly user: string; readonly worktree: string }
  | { readonly kind: "preview"; readonly stage: `pr-${number}`; readonly pr: number }
  | { readonly kind: "staging"; readonly stage: "staging" }
  | { readonly kind: "production"; readonly stage: "production" };

export interface ResolveStageOptions {
  readonly stage?: string;
  readonly mode?: "dev" | "test";
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface StageGuardInput {
  readonly resourceIds?: Readonly<Record<string, string | undefined>>;
  readonly domains?: readonly string[];
  readonly productionIds?: readonly string[];
  readonly productionDomains?: readonly string[];
  readonly allowProduction?: boolean;
  readonly requireProductionOptIn?: boolean;
}

export class StageGuardError extends Error {
  readonly stage: string;
  readonly violations: readonly string[];

  constructor(stage: string, violations: readonly string[]) {
    super(`Stage guard rejected deploy to "${stage}": ${violations.join("; ")}`);
    this.name = "StageGuardError";
    this.stage = stage;
    this.violations = violations;
  }
}

export interface HashedAssetDirectory {
  readonly directory: string;
  readonly path: string;
  readonly hash: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export interface EndpointCheck {
  readonly path: string;
  readonly method?: "GET" | "HEAD" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly redirect?: RequestRedirect;
  readonly timeoutMs?: number;
  readonly expectedStatus?: number | readonly number[];
  readonly expectedHeaders?: Readonly<Record<string, string | RegExp>>;
  readonly bodyIncludes?: readonly string[];
  readonly expectJson?: (parsed: unknown) => boolean | string;
  readonly expectedCommitSha?: string;
}

export interface HyperdriveRefOptions<TDev, TResult> {
  readonly id: string;
  readonly hyperdriveId: string;
  readonly accountId?: string;
  readonly dev?: TDev;
  readonly asOutput: <T>(value: T) => unknown;
  readonly isConnectionLookup: (value: unknown) => value is TResult;
}

export interface VerifyDeploymentOptions {
  readonly maxAttempts?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly timeoutMs?: number;
  readonly commitSha?: string;
  readonly assetHash?: string;
  readonly throwOnFailure?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface EndpointProbeResult {
  readonly url: string;
  readonly method: string;
  readonly ok: boolean;
  readonly status: number;
  readonly attempts: number;
  readonly durationMs: number;
  readonly error?: string;
}

export interface DeploymentReceipt {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly verifiedAt: string;
  readonly commitSha?: string;
  readonly assetHash?: string;
  readonly probes: readonly EndpointProbeResult[];
}

export class DeploymentVerificationError extends Error {
  readonly receipt: DeploymentReceipt;

  constructor(receipt: DeploymentReceipt) {
    const failed = receipt.probes
      .filter((probe) => !probe.ok)
      .map((probe) => `${probe.method} ${probe.url}: ${probe.error ?? `HTTP ${String(probe.status)}`}`);
    super(`Deployment verification failed for ${receipt.baseUrl}: ${failed.join("; ")}`);
    this.name = "DeploymentVerificationError";
    this.receipt = receipt;
  }
}

export type BucketWriteCondition =
  | { readonly ifAbsent: true }
  | { readonly ifVersion: string };

export interface BucketReadResult {
  readonly text: string;
  readonly version: string;
}

export interface R2BucketClient {
  readonly listKeys: (prefix: string) => Promise<readonly string[]>;
  readonly listChildren: (prefix: string) => Promise<readonly string[]>;
  readonly read: (key: string) => Promise<BucketReadResult | undefined>;
  readonly write: (key: string, body: string, condition?: BucketWriteCondition) => Promise<string | undefined>;
  readonly delete: (key: string, ifVersion?: string) => Promise<void>;
  readonly deleteMany: (keys: readonly string[]) => Promise<void>;
}

export type R2BucketConfig =
  | {
      readonly kind: "s3";
      readonly accountId: string;
      readonly bucket: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly endpoint?: string;
      readonly timeoutMs?: number;
      readonly maxRetries?: number;
      readonly fetch?: typeof globalThis.fetch;
    }
  | {
      readonly kind: "api";
      readonly accountId: string;
      readonly bucket: string;
      readonly apiToken: string;
      readonly baseUrl?: string;
      readonly timeoutMs?: number;
      readonly maxRetries?: number;
      readonly fetch?: typeof globalThis.fetch;
    };

export interface WorkerOnlyProvidersOptions {
  readonly from?: string | URL;
  readonly localOnly?: boolean;
  readonly includeCommands?: boolean;
}

export interface ResolveAlchemyStateOptions {
  readonly from?: string | URL;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultPrefix?: string;
}

export class R2RequestError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "R2RequestError";
    this.status = status;
  }
}

export interface BucketErrorInput {
  readonly message: string;
  readonly cause?: Error;
  readonly status?: number;
}

export interface BucketEffectAdapter<E> {
  readonly tryPromise: <A>(options: {
    readonly try: () => Promise<A>;
    readonly catch: (cause: unknown) => E;
  }) => Effect<A, E>;
  readonly makeError: (input: BucketErrorInput) => E;
}

export interface AlchemyBucketObjects<E> {
  readonly listKeys: (prefix: string) => Effect<readonly string[], E>;
  readonly listChildren: (prefix: string) => Effect<readonly string[], E>;
  readonly read: (key: string) => Effect<BucketReadResult | undefined, E>;
  readonly write: (key: string, body: string, condition?: BucketWriteCondition) => Effect<string | undefined, E>;
  readonly delete: (key: string, ifVersion?: string) => Effect<void, E>;
  readonly deleteMany: (keys: readonly string[]) => Effect<void, E>;
}

const ASSET_SKIP_DIRS = new Set([".git", ".alchemy", ".wrangler", "node_modules"]);
const ASSET_HASH_CHUNK_BYTES = 256 * 1024;
const RETRYABLE_STATUSES = new Set([404, 408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530]);
const R2_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function sanitizeSlug(raw: string, fallback: string, maxLen = 24): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function resolveUserSlug(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env.USER ?? env.USERNAME ?? (() => {
    try {
      return os.userInfo().username;
    } catch {
      return "dev";
    }
  })();
  return sanitizeSlug(raw, "dev", 20);
}

function resolveWorktreeSlug(cwd: string): string {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return sanitizeSlug(path.basename(dir), "repo", 24);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return sanitizeSlug(path.basename(path.resolve(cwd)), "repo", 24);
}

function parseExplicitStage(raw: string, defaultUser: string, defaultWorktree: string): StageTarget {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "prod" || trimmed === "production") {
    return { kind: "production", stage: "production" };
  }
  if (trimmed === "staging") {
    return { kind: "staging", stage: "staging" };
  }
  const prMatch = /^pr-(\d+)$/.exec(trimmed);
  if (prMatch) {
    const pr = Number(prMatch[1]);
    if (Number.isSafeInteger(pr) && pr > 0) {
      return { kind: "preview", stage: `pr-${pr}`, pr };
    }
  }
  if (trimmed.startsWith("test_")) {
    const rest = trimmed.slice("test_".length);
    const [userPart = defaultUser, ...wtParts] = rest.split("_");
    const user = sanitizeSlug(userPart, defaultUser, 20);
    const worktree = sanitizeSlug(wtParts.join("_"), defaultWorktree, 24);
    return { kind: "test", stage: `test_${user}_${worktree}`, user, worktree };
  }
  if (trimmed.startsWith("dev_")) {
    const rest = trimmed.slice("dev_".length);
    const [userPart = defaultUser, ...wtParts] = rest.split("_");
    const user = sanitizeSlug(userPart, defaultUser, 20);
    const worktree = sanitizeSlug(wtParts.join("_"), defaultWorktree, 24);
    return { kind: "dev", stage: `dev_${user}_${worktree}`, user, worktree };
  }
  const slug = sanitizeSlug(trimmed, defaultWorktree, 32);
  return { kind: "dev", stage: `dev_${defaultUser}_${slug}`, user: defaultUser, worktree: slug };
}

export function resolveStage(options: ResolveStageOptions = {}): StageTarget {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const user = resolveUserSlug(env);
  const worktree = resolveWorktreeSlug(cwd);
  const explicit = options.stage ?? (options.mode === "test" ? env.ALCHEMY_TEST_STAGE : env.ALCHEMY_STAGE);
  if (explicit && explicit.trim().length > 0) {
    return parseExplicitStage(explicit, user, worktree);
  }
  if (options.mode === "test") {
    return { kind: "test", stage: `test_${user}_${worktree}`, user, worktree };
  }
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const prRaw = env.PR_NUMBER ?? env.GITHUB_REF?.match(/^refs\/pull\/(\d+)\//)?.[1];
    const pr = prRaw ? Number(prRaw) : NaN;
    if (Number.isSafeInteger(pr) && pr > 0) {
      return { kind: "preview", stage: `pr-${pr}`, pr };
    }
  }
  return { kind: "dev", stage: `dev_${user}_${worktree}`, user, worktree };
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.hostname.replace(/\.+$/, "");
  } catch {
    return trimmed
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/\.+$/, "");
  }
}

function matchesProductionDomain(candidate: string, forbidden: ReadonlySet<string>): boolean {
  if (forbidden.has(candidate)) return true;
  for (const pattern of forbidden) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (candidate.endsWith(suffix) && candidate.length > suffix.length) return true;
    }
  }
  return false;
}

export function assertStageGuard(target: StageTarget, input: StageGuardInput): void {
  const violations: string[] = [];
  if (target.kind === "production") {
    if (input.allowProduction === false || (input.requireProductionOptIn && input.allowProduction !== true)) {
      violations.push("production deploy requires explicit allowProduction opt-in");
    }
  } else {
    const forbiddenIds = new Set((input.productionIds ?? []).map((id) => id.trim()).filter(Boolean));
    for (const [name, value] of Object.entries(input.resourceIds ?? {})) {
      if (value && forbiddenIds.has(value.trim())) {
        violations.push(`non-production stage "${target.stage}" references production resource id "${name}" (${value})`);
      }
    }
    const forbiddenDomains = new Set((input.productionDomains ?? []).map(normalizeHost).filter(Boolean));
    for (const domain of input.domains ?? []) {
      const normalized = normalizeHost(domain);
      if (normalized && matchesProductionDomain(normalized, forbiddenDomains)) {
        violations.push(`non-production stage "${target.stage}" binds production domain "${domain}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new StageGuardError(target.stage, violations);
  }
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectAssetFiles(rootDir: string, relDir = "", out: string[] = [], seenDirs = new Set<string>()): string[] {
  const current = relDir ? path.join(rootDir, relDir) : rootDir;
  const real = fs.realpathSync(current);
  if (seenDirs.has(real)) return out; // a symlink cycle back to an ancestor
  seenDirs.add(real);
  const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === ".DS_Store") continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    // A symlinked asset is still an asset: follow it, or its bytes never reach the hash.
    const stat = entry.isSymbolicLink() ? fs.statSync(path.join(rootDir, rel), { throwIfNoEntry: false }) : undefined;
    if (entry.isDirectory() || stat?.isDirectory()) {
      if (ASSET_SKIP_DIRS.has(entry.name)) continue;
      collectAssetFiles(rootDir, rel, out, seenDirs);
    } else if (entry.isFile() || stat?.isFile()) {
      out.push(rel);
    }
  }
  seenDirs.delete(real);
  return out;
}

export function hashAssetDirectory(dir: string): HashedAssetDirectory {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Asset directory does not exist: ${absDir}`);
  }
  const files = collectAssetFiles(absDir);
  if (files.length === 0) {
    throw new Error(`Asset directory is empty: ${absDir}`);
  }
  const hasher = createHash("sha256");
  const chunk = Buffer.allocUnsafe(ASSET_HASH_CHUNK_BYTES);
  let totalBytes = 0;
  for (const rel of files) {
    const fd = fs.openSync(path.join(absDir, rel), "r");
    try {
      const size = fs.fstatSync(fd).size;
      totalBytes += size;
      hasher.update(`${rel}\0${String(size)}\0`);
      for (;;) {
        const read = fs.readSync(fd, chunk, 0, chunk.byteLength, null);
        if (read === 0) break;
        hasher.update(read === chunk.byteLength ? chunk : chunk.subarray(0, read));
      }
      hasher.update("\0");
    } finally {
      fs.closeSync(fd);
    }
  }
  const hash = hasher.digest("hex");
  return { directory: absDir, path: absDir, hash, fileCount: files.length, totalBytes };
}

function resolveProbeUrl(baseUrl: string, targetPath: string): string {
  if (/^https?:\/\//i.test(targetPath)) return targetPath;
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const normalizedPath = targetPath.startsWith("/") ? targetPath.slice(1) : targetPath;
  return new URL(normalizedPath, normalizedBase).toString();
}

function matchesStatus(status: number, expected: number | readonly number[] | undefined): boolean {
  if (expected === undefined) return status === 200;
  return typeof expected === "number" ? status === expected : expected.includes(status);
}

function extractCommitSha(headers: Headers, parsedJson: unknown): string | undefined {
  const headerSha = headers.get("x-commit-sha") ?? headers.get("x-git-sha");
  if (headerSha && headerSha.trim().length > 0) return headerSha.trim();
  if (typeof parsedJson === "object" && parsedJson !== null && !Array.isArray(parsedJson)) {
    const record = parsedJson as Record<string, unknown>;
    for (const key of ["commitSha", "commit", "sha"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  return undefined;
}

function validateProbeResponse(
  check: EndpointCheck,
  status: number,
  headers: Headers,
  bodyText: string,
  defaultCommitSha: string | undefined,
): string | undefined {
  if (!matchesStatus(status, check.expectedStatus)) {
    return `expected HTTP ${String(check.expectedStatus ?? 200)}, got ${String(status)}`;
  }
  for (const [name, expected] of Object.entries(check.expectedHeaders ?? {})) {
    const actual = headers.get(name);
    if (actual === null) return `missing expected header "${name}"`;
    if (typeof expected === "string" ? !actual.includes(expected) : !expected.test(actual)) {
      return `header "${name}" value "${actual}" did not match ${String(expected)}`;
    }
  }
  for (const needle of check.bodyIncludes ?? []) {
    if (!bodyText.includes(needle)) {
      return `response body did not contain "${needle}"`;
    }
  }
  const expectedSha = check.expectedCommitSha ?? (check.expectJson ? defaultCommitSha : undefined);
  let parsedJson: unknown;
  const needsJson = check.expectJson !== undefined || (expectedSha !== undefined && headers.get("content-type")?.includes("application/json"));
  if (needsJson) {
    try {
      parsedJson = JSON.parse(bodyText) as unknown;
    } catch (error) {
      return `response body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (check.expectJson) {
    const verdict = check.expectJson(parsedJson);
    if (verdict !== true) {
      return typeof verdict === "string" ? verdict : "JSON predicate returned false";
    }
  }
  if (expectedSha) {
    const actualSha = extractCommitSha(headers, parsedJson);
    const shaMatches = Boolean(
      actualSha
      && (actualSha.startsWith(expectedSha) || (actualSha.length >= 7 && expectedSha.startsWith(actualSha))),
    );
    if (!shaMatches) {
      return `expected commit SHA "${expectedSha}", got "${actualSha ?? "none"}"`;
    }
  }
  return undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

async function probeOnce(
  url: string,
  check: EndpointCheck,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  defaultCommitSha: string | undefined,
): Promise<{ readonly ok: boolean; readonly status: number; readonly retryable: boolean; readonly error?: string }> {
  const method = check.method ?? "GET";
  const effectiveTimeoutMs = Math.max(100, check.timeoutMs ?? timeoutMs);
  try {
    const response = await fetchFn(url, {
      method,
      headers: check.headers,
      body: check.body,
      ...(check.redirect !== undefined ? { redirect: check.redirect } : {}),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    let bodyText = "";
    if (method === "HEAD") {
      await cancelBody(response);
    } else {
      bodyText = await response.text();
    }
    const mismatch = validateProbeResponse(check, response.status, response.headers, bodyText, defaultCommitSha);
    if (!mismatch) return { ok: true, status: response.status, retryable: false };
    const retryable =
      (RETRYABLE_STATUSES.has(response.status) && !matchesStatus(response.status, check.expectedStatus))
      || mismatch.startsWith("expected commit SHA ");
    return { ok: false, status: response.status, retryable, error: mismatch };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      retryable: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function verifyDeploymentEndpoints(
  baseUrl: string,
  endpoints: readonly EndpointCheck[],
  options: VerifyDeploymentOptions = {},
): Promise<DeploymentReceipt> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const sleepFn = options.sleep ?? defaultSleep;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 6);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 500);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 8_000);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 10_000);

  const probes = await Promise.all(endpoints.map(async (check): Promise<EndpointProbeResult> => {
    const url = resolveProbeUrl(baseUrl, check.path);
    const method = check.method ?? "GET";
    const started = performance.now();
    let attempts = 0;
    let lastStatus = 0;
    let lastError: string | undefined;
    let passed = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      const result = await probeOnce(url, check, fetchFn, timeoutMs, options.commitSha);
      lastStatus = result.status;
      if (result.ok) {
        passed = true;
        lastError = undefined;
        break;
      }
      lastError = result.error;
      if (!result.retryable || attempt === maxAttempts) break;
      const baseDelay = Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
      const delay = baseDelay > 0 ? Math.min(maxDelayMs, Math.round(baseDelay * (0.75 + Math.random() * 0.5))) : 0;
      if (delay > 0) await sleepFn(delay);
    }

    return {
      url,
      method,
      ok: passed,
      status: lastStatus,
      attempts,
      durationMs: Math.round(performance.now() - started),
      ...(lastError !== undefined ? { error: lastError } : {}),
    };
  }));

  const receipt: DeploymentReceipt = {
    ok: probes.every((probe) => probe.ok),
    baseUrl,
    verifiedAt: new Date().toISOString(),
    ...(options.commitSha !== undefined ? { commitSha: options.commitSha } : {}),
    ...(options.assetHash !== undefined ? { assetHash: options.assetHash } : {}),
    probes,
  };
  if (!receipt.ok && options.throwOnFailure !== false) {
    throw new DeploymentVerificationError(receipt);
  }
  return receipt;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key: string | Uint8Array, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(bucket: string, key?: string): string {
  const encodedBucket = encodeRfc3986(bucket);
  if (!key) return `/${encodedBucket}`;
  return `/${encodedBucket}/${key.split("/").map(encodeRfc3986).join("/")}`;
}

function canonicalQueryString(params: readonly [string, string][]): string {
  return params
    .map(([key, val]): [string, string] => [encodeRfc3986(key), encodeRfc3986(val)])
    .sort(([aKey, aVal], [bKey, bVal]) => compareCodePoints(aKey, bKey) || compareCodePoints(aVal, bVal))
    .map(([key, val]) => `${key}=${val}`)
    .join("&");
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g, (full, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "quot") return '"';
    if (named === "apos") return "'";
    return "&";
  });
}

const xmlTagPatternCache = new Map<string, RegExp>();
function xmlTagPattern(tag: string): RegExp {
  let pattern = xmlTagPatternCache.get(tag);
  if (!pattern) {
    pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
    xmlTagPatternCache.set(tag, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function extractXmlTagValues(xml: string, tag: string): string[] {
  const matches: string[] = [];
  for (const match of xml.matchAll(xmlTagPattern(tag))) {
    if (match[1] !== undefined) matches.push(decodeXmlEntities(match[1]));
  }
  return matches;
}

function extractXmlBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = [];
  for (const match of xml.matchAll(xmlTagPattern(tag))) {
    if (match[1] !== undefined) blocks.push(match[1]);
  }
  return blocks;
}

const sigV4KeyCache = new Map<string, Buffer>();
function sigV4SigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  const cacheKey = `${dateStamp}\0${region}\0${service}\0${secretAccessKey}`;
  const cached = sigV4KeyCache.get(cacheKey);
  if (cached) return cached;
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  if (sigV4KeyCache.size >= 32) {
    const oldest = sigV4KeyCache.keys().next().value;
    if (oldest !== undefined) sigV4KeyCache.delete(oldest);
  }
  sigV4KeyCache.set(cacheKey, kSigning);
  return kSigning;
}

function formatAmzDate(now: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function signS3Request(options: {
  readonly method: string;
  readonly host: string;
  readonly canonicalUri: string;
  readonly query: string;
  readonly payloadHash: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly now?: Date;
}): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(options.now ?? new Date());
  const region = "auto";
  const service = "s3";
  const allHeaders: Record<string, string> = {
    host: options.host,
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [key, value] of Object.entries(options.extraHeaders ?? {})) {
    allHeaders[key.toLowerCase()] = value.trim().replace(/[ \t]+/g, " ");
  }
  const sortedNames = Object.keys(allHeaders).sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${allHeaders[name]}\n`).join("");
  const signedHeaders = sortedNames.join(";");
  const canonicalRequest = [
    options.method,
    options.canonicalUri,
    options.query,
    canonicalHeaders,
    signedHeaders,
    options.payloadHash,
  ].join("\n");
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = sigV4SigningKey(options.secretAccessKey, dateStamp, region, service);
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    ...allHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

interface R2Transport {
  readonly label: string;
  readonly list: (prefix: string, delimiter?: string) => Promise<{ readonly keys: string[]; readonly children: string[] }>;
  readonly sendObject: (options: {
    readonly method: "GET" | "PUT" | "DELETE";
    readonly key: string;
    readonly body?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly retryNetworkErrors?: boolean;
  }) => Promise<Response>;
  readonly deleteBatch?: (keys: readonly string[]) => Promise<boolean>;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}

async function runWithConcurrency<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function buildR2BucketClient(transport: R2Transport): R2BucketClient {
  return {
    async listKeys(prefix) {
      return (await transport.list(prefix)).keys;
    },
    async listChildren(prefix) {
      const normalized = prefix.length > 0 && !prefix.endsWith("/") ? `${prefix}/` : prefix;
      const { children } = await transport.list(normalized, "/");
      return children.map((entry) => entry.slice(normalized.length).replace(/\/$/, "")).filter(Boolean);
    },
    async read(key) {
      const response = await transport.sendObject({ method: "GET", key });
      if (response.status === 404) {
        await cancelBody(response);
        return undefined;
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new R2RequestError(`${transport.label} read "${key}" failed (HTTP ${String(response.status)})`, response.status);
      }
      const text = await response.text();
      return { text, version: response.headers.get("etag") ?? sha256Hex(text) };
    },
    async write(key, body, condition) {
      const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
      const isCreateOnly = Boolean(condition && "ifAbsent" in condition);
      if (isCreateOnly) headers["if-none-match"] = "*";
      else if (condition && "ifVersion" in condition) headers["if-match"] = condition.ifVersion;
      const response = await transport.sendObject({ method: "PUT", key, body, headers, retryNetworkErrors: !isCreateOnly });
      if (condition && (response.status === 412 || response.status === 409)) {
        await cancelBody(response);
        return undefined;
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new R2RequestError(`${transport.label} write "${key}" failed (HTTP ${String(response.status)})`, response.status);
      }
      await cancelBody(response);
      return response.headers.get("etag") ?? sha256Hex(body);
    },
    async delete(key, ifVersion) {
      const headers = ifVersion ? { "if-match": ifVersion } : undefined;
      const response = await transport.sendObject({ method: "DELETE", key, headers });
      if (response.status === 404 || (ifVersion && (response.status === 412 || response.status === 409))) {
        await cancelBody(response);
        return;
      }
      if (!response.ok) {
        await cancelBody(response);
        throw new R2RequestError(`${transport.label} delete "${key}" failed (HTTP ${String(response.status)})`, response.status);
      }
      await cancelBody(response);
    },
    async deleteMany(keys) {
      if (!keys.length) return;
      if (transport.deleteBatch) {
        const chunks: (readonly string[])[] = [];
        for (let i = 0; i < keys.length; i += 1000) chunks.push(keys.slice(i, i + 1000));
        const firstHandled = await transport.deleteBatch(chunks[0]!);
        if (!firstHandled) {
          await runWithConcurrency(keys, 10, (key) => this.delete(key));
          return;
        }
        if (chunks.length > 1) {
          await runWithConcurrency(chunks.slice(1), 4, async (chunk) => {
            const handled = await transport.deleteBatch!(chunk);
            if (!handled) await runWithConcurrency(chunk, 10, (key) => this.delete(key));
          });
        }
      } else {
        await runWithConcurrency(keys, 10, (key) => this.delete(key));
      }
    },
  };
}

async function fetchWithR2Retry(
  send: () => Promise<Response>,
  maxRetries: number,
  retryNetworkErrors = true,
): Promise<Response> {
  const attempts = Math.max(1, maxRetries + 1);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await send();
      if (attempt >= attempts || !R2_RETRYABLE_STATUSES.has(response.status)) return response;
      await cancelBody(response);
    } catch (error) {
      if (!retryNetworkErrors || attempt >= attempts) throw error;
    }
    const baseDelay = Math.min(2_000, 150 * 2 ** (attempt - 1));
    await defaultSleep(Math.round(baseDelay * (0.75 + Math.random() * 0.5)));
  }
}

function createS3R2Client(config: Extract<R2BucketConfig, { readonly kind: "s3" }>): R2BucketClient {
  const fetchFn = config.fetch ?? globalThis.fetch;
  const timeoutMs = Math.max(100, config.timeoutMs ?? 30_000);
  const maxRetries = Math.max(0, config.maxRetries ?? 2);
  const endpoint = new URL(config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`);
  const endpointPrefix = endpoint.pathname.replace(/\/+$/, "");

  async function request(options: {
    readonly method: string;
    readonly key?: string;
    readonly query?: readonly [string, string][];
    readonly body?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly retryNetworkErrors?: boolean;
  }): Promise<Response> {
    const canonicalUri = `${endpointPrefix}${encodeS3Path(config.bucket, options.key)}`;
    const queryString = options.query ? canonicalQueryString(options.query) : "";
    const payloadHash = sha256Hex(options.body ?? "");
    const url = `${endpoint.origin}${canonicalUri}${queryString ? `?${queryString}` : ""}`;
    return fetchWithR2Retry(() => {
      const signed = signS3Request({
        method: options.method,
        host: endpoint.host,
        canonicalUri,
        query: queryString,
        payloadHash,
        extraHeaders: options.headers,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      });
      return fetchFn(url, {
        method: options.method,
        headers: signed,
        signal: AbortSignal.timeout(timeoutMs),
        ...(options.body !== undefined ? { body: options.body } : {}),
      });
    }, maxRetries, options.retryNetworkErrors ?? true);
  }

  return buildR2BucketClient({
    label: "R2 S3",
    async list(prefix, delimiter) {
      const keys: string[] = [];
      const children: string[] = [];
      let continuationToken: string | undefined;
      for (;;) {
        const query: [string, string][] = [["list-type", "2"], ["prefix", prefix]];
        if (delimiter) query.push(["delimiter", delimiter]);
        if (continuationToken) query.push(["continuation-token", continuationToken]);
        const response = await request({ method: "GET", query });
        const xml = await response.text();
        if (!response.ok) {
          throw new R2RequestError(`R2 S3 list failed (HTTP ${String(response.status)})`, response.status);
        }
        for (const block of extractXmlBlocks(xml, "Contents")) keys.push(...extractXmlTagValues(block, "Key"));
        for (const block of extractXmlBlocks(xml, "CommonPrefixes")) children.push(...extractXmlTagValues(block, "Prefix"));
        const truncated = extractXmlTagValues(xml, "IsTruncated")[0] === "true";
        continuationToken = extractXmlTagValues(xml, "NextContinuationToken")[0];
        if (!truncated || !continuationToken) break;
      }
      return { keys, children };
    },
    sendObject: (options) => request(options),
    async deleteBatch(keys) {
      const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${keys.map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`).join("")}</Delete>`;
      const contentMd5 = createHash("md5").update(body).digest("base64");
      const response = await request({
        method: "POST",
        query: [["delete", ""]],
        body,
        headers: { "content-type": "application/xml", "content-md5": contentMd5 },
      });
      if (response.status === 405 || response.status === 501) {
        await cancelBody(response);
        return false;
      }
      const xml = await response.text();
      if (!response.ok) {
        throw new R2RequestError(`R2 S3 batch delete failed (HTTP ${String(response.status)})`, response.status);
      }
      const errors = extractXmlBlocks(xml, "Error");
      if (errors.length > 0) {
        const failedKey = extractXmlTagValues(errors[0]!, "Key")[0] ?? "unknown";
        const message = extractXmlTagValues(errors[0]!, "Message")[0] ?? "delete error";
        throw new R2RequestError(`R2 S3 batch delete failed for "${failedKey}": ${message}`, response.status);
      }
      return true;
    },
  });
}

function createApiR2Client(config: Extract<R2BucketConfig, { readonly kind: "api" }>): R2BucketClient {
  const fetchFn = config.fetch ?? globalThis.fetch;
  const timeoutMs = Math.max(100, config.timeoutMs ?? 30_000);
  const maxRetries = Math.max(0, config.maxRetries ?? 2);
  const baseUrl = (config.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
  const objectsBase = `${baseUrl}/accounts/${encodeURIComponent(config.accountId)}/r2/buckets/${encodeURIComponent(config.bucket)}/objects`;
  const authHeader = { authorization: `Bearer ${config.apiToken}` };
  const encodeKeyPath = (key: string) => key.split("/").map(encodeURIComponent).join("/");

  return buildR2BucketClient({
    label: "Cloudflare R2 API",
    async list(prefix, delimiter) {
      const keys: string[] = [];
      const children: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const url = new URL(objectsBase);
        if (prefix) url.searchParams.set("prefix", prefix);
        if (delimiter) url.searchParams.set("delimiter", delimiter);
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await fetchWithR2Retry(
          () => fetchFn(url, { method: "GET", headers: authHeader, signal: AbortSignal.timeout(timeoutMs) }),
          maxRetries,
        );
        if (!response.ok) {
          await cancelBody(response);
          throw new R2RequestError(`Cloudflare R2 API list failed (HTTP ${String(response.status)})`, response.status);
        }
        const payload = (await response.json()) as {
          readonly success?: boolean;
          readonly result?: readonly { readonly key?: string }[];
          readonly result_info?: {
            readonly cursor?: string;
            readonly is_truncated?: boolean;
            readonly delimited?: readonly string[];
          };
        };
        if (payload.success === false) {
          throw new R2RequestError("Cloudflare R2 API list returned success=false", response.status);
        }
        for (const item of payload.result ?? []) if (typeof item.key === "string") keys.push(item.key);
        for (const item of payload.result_info?.delimited ?? []) if (typeof item === "string") children.push(item);
        const nextCursor = payload.result_info?.cursor;
        if (!payload.result_info?.is_truncated || !nextCursor) break;
        cursor = nextCursor;
      }
      return { keys, children };
    },
    sendObject: ({ method, key, body, headers, retryNetworkErrors }) =>
      fetchWithR2Retry(
        () =>
          fetchFn(`${objectsBase}/${encodeKeyPath(key)}`, {
            method,
            headers: { ...authHeader, ...(headers ?? {}) },
            signal: AbortSignal.timeout(timeoutMs),
            ...(body !== undefined ? { body } : {}),
          }),
        maxRetries,
        retryNetworkErrors ?? true,
      ),
  });
}

export function createR2BucketClient(config: R2BucketConfig): R2BucketClient {
  switch (config.kind) {
    case "s3":
      return createS3R2Client(config);
    case "api":
      return createApiR2Client(config);
    default: {
      const _exhaustive: never = config;
      throw new Error(`Unsupported R2BucketConfig: ${String(_exhaustive)}`);
    }
  }
}

export function makeR2BucketObjects<E>(
  config: R2BucketConfig,
  adapter: BucketEffectAdapter<E>,
): AlchemyBucketObjects<E> {
  const client = createR2BucketClient(config);
  const toError = (operation: string, cause: unknown): E => {
    const status = cause instanceof R2RequestError ? cause.status : undefined;
    const message = cause instanceof Error ? cause.message : `R2 ${operation} failed: ${String(cause)}`;
    return adapter.makeError({
      message,
      ...(cause instanceof Error ? { cause } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  };
  return {
    listKeys: (prefix) => adapter.tryPromise({ try: () => client.listKeys(prefix), catch: (cause) => toError("listKeys", cause) }),
    listChildren: (prefix) => adapter.tryPromise({ try: () => client.listChildren(prefix), catch: (cause) => toError("listChildren", cause) }),
    read: (key) => adapter.tryPromise({ try: () => client.read(key), catch: (cause) => toError("read", cause) }),
    write: (key, body, condition) => adapter.tryPromise({ try: () => client.write(key, body, condition), catch: (cause) => toError("write", cause) }),
    delete: (key, ifVersion) => adapter.tryPromise({ try: () => client.delete(key, ifVersion), catch: (cause) => toError("delete", cause) }),
    deleteMany: (keys) => adapter.tryPromise({ try: () => client.deleteMany(keys), catch: (cause) => toError("deleteMany", cause) }),
  };
}

export const HYPERDRIVE_LOOKUP_TYPE_ID = Symbol.for("alchemy/Cloudflare/Hyperdrive/ConnectionLookup");

export function createHyperdriveRef<TDev, TResult>(
  options: HyperdriveRefOptions<TDev, TResult>,
): TResult {
  const id = options.id.trim();
  if (!id) throw new Error("Hyperdrive reference requires a non-empty id");
  const hyperdriveId = options.hyperdriveId.trim();
  if (!hyperdriveId) throw new Error(`Hyperdrive reference "${id}" requires a non-empty hyperdriveId`);
  const ref: unknown = {
    [HYPERDRIVE_LOOKUP_TYPE_ID]: true,
    Type: "Cloudflare.Hyperdrive",
    LogicalId: id,
    hyperdriveId: options.asOutput(hyperdriveId),
    name: options.asOutput(id),
    accountId: options.asOutput(options.accountId?.trim() ?? ""),
    dev: options.asOutput<TDev | undefined>(options.dev),
  };
  if (!options.isConnectionLookup(ref)) {
    throw new Error(`Invalid Hyperdrive lookup reference for "${id}"`);
  }
  return ref;
}

function loadFromOrigin(from: string | URL | undefined): (specifier: string) => Promise<any> {
  const origin = from ?? pathToFileURL(path.join(process.cwd(), "package.json"));
  const req = createRequire(origin);
  return (specifier: string) => import(pathToFileURL(req.resolve(specifier)).href);
}

export async function workerOnlyProviders<ROut = unknown>(
  options: WorkerOnlyProvidersOptions = {},
): Promise<Layer<ROut, never, never>> {
  const load = loadFromOrigin(options.from);
  if (options.localOnly) {
    const [LayerMod, ProviderMod, ProviderLayerMod, WorkerMod, LocalWorkerMod, LocalRuntimeMod, CfEnvMod, AuthMod, CredsStoreMod, ProfStoreMod, RandomMod, CommandMod] = await Promise.all([
      load("effect/Layer"),
      load("alchemy/Provider"),
      load("alchemy/Local/ProviderLayer"),
      load("@alchemy.run/cloudflare/Workers/Worker"),
      load("@alchemy.run/cloudflare/Workers/LocalWorkerProvider"),
      load("@alchemy.run/cloudflare/LocalRuntime"),
      load("@alchemy.run/cloudflare/CloudflareEnvironment"),
      load("@alchemy.run/cloudflare/Auth/AuthProvider"),
      load("alchemy/Auth/Credentials"),
      load("alchemy/Auth/Profile"),
      load("alchemy/Random"),
      options.includeCommands ? load("alchemy/Command") : Promise.resolve(undefined),
    ]);
    const cfEnvLive = CfEnvMod.fromProfile().pipe(
      LayerMod.provideMerge(AuthMod.CloudflareAuth),
      LayerMod.provideMerge(ProfStoreMod.ProfileStoreLive),
      LayerMod.provideMerge(CredsStoreMod.CredentialsStoreLive),
    );
    const localWorkerLayer = LocalWorkerMod.LocalWorkerProvider().pipe(LayerMod.provide(LocalRuntimeMod.localRuntimeServices()));
    const dualWorkerProvider = ProviderLayerMod.dual(WorkerMod.Worker, {
      local: () => localWorkerLayer,
      live: () => LayerMod.die(new Error("workerOnlyProviders({ localOnly: true }) cannot deploy live")),
    });
    class CloudflareProviders extends ProviderMod.ProviderCollection()("Cloudflare") {}
    let layer = LayerMod.effect(CloudflareProviders, ProviderMod.collection([WorkerMod.Worker, RandomMod.Random])).pipe(
      LayerMod.provide(dualWorkerProvider),
      LayerMod.provideMerge(RandomMod.RandomProvider()),
      LayerMod.provideMerge(cfEnvLive),
    );
    if (CommandMod) layer = layer.pipe(LayerMod.provideMerge(CommandMod.providers()));
    return layer.pipe(LayerMod.orDie);
  }
  const [
    LayerMod,
    ProviderMod,
    WorkerMod,
    WorkerProviderMod,
    CredentialsMod,
    CfEnvMod,
    AccessMod,
    AuthMod,
    CredsStoreMod,
    ProfStoreMod,
    Http1Mod,
    RandomMod,
    CommandMod,
  ] = await Promise.all([
    load("effect/Layer"),
    load("alchemy/Provider"),
    load("@alchemy.run/cloudflare/Workers/Worker"),
    load("@alchemy.run/cloudflare/Workers/WorkerProvider"),
    load("@alchemy.run/cloudflare/Credentials"),
    load("@alchemy.run/cloudflare/CloudflareEnvironment"),
    load("@alchemy.run/cloudflare/Access"),
    load("@alchemy.run/cloudflare/Auth/AuthProvider"),
    load("alchemy/Auth/Credentials"),
    load("alchemy/Auth/Profile"),
    load("alchemy/Util/Http1Dispatcher"),
    load("alchemy/Random"),
    options.includeCommands ? load("alchemy/Command") : Promise.resolve(undefined),
  ]);
  const apiLive = CredentialsMod.fromAuthProvider().pipe(
    LayerMod.provideMerge(CfEnvMod.fromProfile()),
    LayerMod.provideMerge(AuthMod.CloudflareAuth),
    LayerMod.provideMerge(AccessMod.AccessLive),
    LayerMod.provideMerge(ProfStoreMod.ProfileStoreLive),
    LayerMod.provideMerge(CredsStoreMod.CredentialsStoreLive),
    LayerMod.provideMerge(Http1Mod.Http1FetchHttpClient),
  );
  class CloudflareProviders extends ProviderMod.ProviderCollection()("Cloudflare") {}
  let layer = LayerMod.effect(CloudflareProviders, ProviderMod.collection([WorkerMod.Worker, RandomMod.Random])).pipe(
    LayerMod.provide(WorkerProviderMod.WorkerProvider()),
    LayerMod.provideMerge(RandomMod.RandomProvider()),
  );
  if (CommandMod) layer = layer.pipe(LayerMod.provideMerge(CommandMod.providers()));
  return layer.pipe(LayerMod.provideMerge(apiLive), LayerMod.orDie);
}

export async function resolveAlchemyStateLayer<TState = unknown>(
  options: ResolveAlchemyStateOptions = {},
): Promise<Layer<TState, never, never>> {
  const env = options.env ?? process.env;
  const load = loadFromOrigin(options.from);
  if (env.ALCHEMY_STATE_STORE === "cloudflare") {
    const StateStoreMod = await load("@alchemy.run/cloudflare/StateStore");
    return StateStoreMod.state({
      ...(env.CLOUDFLARE_ACCOUNT_ID ? { accountId: env.CLOUDFLARE_ACCOUNT_ID } : {}),
    });
  }
  const bucket = env.R2_STATE_BUCKET;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = env.R2_STATE_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_STATE_SECRET_ACCESS_KEY;
  if (bucket && accountId && accessKeyId && secretAccessKey) {
    const [EffectMod, LayerMod, ScopeMod, BucketStateMod, StateMod] = await Promise.all([
      load("effect/Effect"),
      load("effect/Layer"),
      load("effect/Scope"),
      load("alchemy/State/BucketState"),
      load("alchemy/State/State"),
    ]);
    const objects = makeR2BucketObjects(
      { kind: "s3", accountId, bucket, accessKeyId, secretAccessKey },
      {
        tryPromise: EffectMod.tryPromise,
        makeError: ({ message, cause, status }) =>
          new StateMod.StateStoreError({
            message,
            ...(cause ? { cause } : {}),
            ...(status !== undefined ? { http: { status } } : {}),
          }),
      },
    );
    return LayerMod.effect(
      StateMod.State,
      EffectMod.gen(function* () {
        const context = yield* EffectMod.context();
        const scope = yield* EffectMod.scope;
        const make = BucketStateMod.makeBucketState({
          id: "r2",
          label: "Cloudflare R2",
          prefix: env.R2_STATE_PREFIX ?? options.defaultPrefix ?? "alchemy/",
          objects: EffectMod.succeed(objects),
        }).pipe(ScopeMod.provide(scope), EffectMod.provideContext(context));
        return yield* EffectMod.cached(make);
      }),
    );
  }
  const LocalStateMod = await load("alchemy/State/LocalState");
  return LocalStateMod.localState();
}

const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;
const WORKER_TEXT_ENCODER = new TextEncoder();

export type BoundedJsonResult<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string };

/** Read and parse a JSON Request body with a strict byte cap, cancelling the stream immediately on overflow. */
export async function boundedJsonBody<T = unknown>(
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
): Promise<BoundedJsonResult<T>> {
  const limit = Math.max(1, maxBytes);
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLength = Number(declared);
    if (Number.isFinite(parsedLength) && parsedLength > limit) {
      await request.body?.cancel();
      return { ok: false, status: 413, error: `Request body exceeds ${limit} bytes` };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "JSON body is required" };
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = request.body.getReader();
  let received = 0;
  let text = "";
  try {
    let step = await reader.read();
    while (!step.done) {
      received += step.value.byteLength;
      if (received > limit) {
        await reader.cancel();
        return { ok: false, status: 413, error: `Request body exceeds ${limit} bytes` };
      }
      text += decoder.decode(step.value, { stream: true });
      step = await reader.read();
    }
    text += decoder.decode();
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, status: 400, error: "Invalid JSON body" };
  } finally {
    reader.releaseLock();
  }
}

const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** Baseline defensive HTTP response headers for Worker responses, merged with optional overrides. */
export function securityHeaders(overrides?: Readonly<Record<string, string>>): Record<string, string> {
  return overrides ? { ...DEFAULT_SECURITY_HEADERS, ...overrides } : { ...DEFAULT_SECURITY_HEADERS };
}

/** Constant-time bearer/API token comparison via SHA-256 digests and XOR accumulation (Web Crypto compatible). */
export async function constantTimeTokenEqual(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const [left, right] = await Promise.all([
    globalThis.crypto.subtle.digest("SHA-256", WORKER_TEXT_ENCODER.encode(provided)),
    globalThis.crypto.subtle.digest("SHA-256", WORKER_TEXT_ENCODER.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
