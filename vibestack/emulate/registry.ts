import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { parseTomlStringArray } from "../util.ts";
import {
  CORS_HEADERS,
  createEmulatorServer,
  type EmulatorOptions,
  type ParsedRequest,
  type RunningEmulator,
  saveJsonAtomic,
} from "./server.ts";

// ---------------------------------------------------------------------------
// 1. Emulator verification manifest schema & contract hashing
// ---------------------------------------------------------------------------

/** Default manifest location relative to project root. */
export const DEFAULT_MANIFEST_PATH = "emulators/manifest.json";

export type EmulatorKind = "http" | "ws" | "grpc" | "llm" | "voice" | "image" | "maps" | "custom";
export type EmulatorProvider = "emulate-builtin" | "vibestack-custom" | "local-model" | "canned-fixture";
export type EmulatorVerificationStatus = "verified" | "unverified" | "stale";

/** Single emulated external service entry recorded in `emulators/manifest.json`. */
export interface EmulatorEntry {
  readonly service: string;
  readonly kind: EmulatorKind;
  readonly provider: EmulatorProvider;
  readonly baseUrlEnv: string;
  readonly docsUrl?: string;
  readonly files: readonly string[];
  readonly status: EmulatorVerificationStatus;
  readonly contractHash: string;
  readonly verifiedAt?: string;
  readonly verifiedEndpoints?: readonly string[];
  readonly capturesDir?: string;
  readonly notes?: string;
  readonly startCommand?: string;
  readonly port?: number;
  readonly healthPath?: string;
}

/** Root manifest schema persisted at `emulators/manifest.json`. */
export interface EmulatorManifest {
  readonly version: 1;
  readonly entries: readonly EmulatorEntry[];
  /** Optional hostnames (exact or `*.domain`) excluded from `emulate audit` (e.g. static user-facing links). */
  readonly ignoreHosts?: readonly string[];
  /** Optional relative directories excluded from `emulate audit` (e.g. emulator harness directories). */
  readonly ignoreDirs?: readonly string[];
}

/** Entry decorated with live hash resolution and staleness diagnostics. */
export interface ResolvedEmulatorEntry extends EmulatorEntry {
  readonly currentContractHash: string;
  readonly effectiveStatus: EmulatorVerificationStatus;
  readonly missingFiles: readonly string[];
  readonly reason?: string;
}

/** Summary of resolved verification statuses across all manifest entries. */
export interface ResolvedManifestStatus {
  readonly manifestPath: string;
  readonly exists: boolean;
  readonly entries: readonly ResolvedEmulatorEntry[];
  readonly summary: {
    readonly total: number;
    readonly verified: number;
    readonly unverified: number;
    readonly stale: number;
  };
}

const VALID_KINDS = new Set<string>(["http", "ws", "grpc", "llm", "voice", "image", "maps", "custom"]);
const VALID_PROVIDERS = new Set<string>(["emulate-builtin", "vibestack-custom", "local-model", "canned-fixture"]);
const VALID_STATUSES = new Set<string>(["verified", "unverified", "stale"]);

function normalizeRelPosix(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function validateEntry(raw: unknown, index: number, source: string): EmulatorEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source}: entries[${index}] must be an object`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.service !== "string" || !rec.service.trim()) {
    throw new Error(`${source}: entries[${index}].service must be a non-empty string`);
  }
  if (typeof rec.kind !== "string" || !VALID_KINDS.has(rec.kind)) {
    throw new Error(`${source}: entries[${index}].kind must be one of ${[...VALID_KINDS].join(", ")}`);
  }
  if (typeof rec.provider !== "string" || !VALID_PROVIDERS.has(rec.provider)) {
    throw new Error(`${source}: entries[${index}].provider must be one of ${[...VALID_PROVIDERS].join(", ")}`);
  }
  if (typeof rec.baseUrlEnv !== "string") {
    throw new Error(`${source}: entries[${index}].baseUrlEnv must be a string`);
  }
  if (!Array.isArray(rec.files) || rec.files.some((f) => typeof f !== "string")) {
    throw new Error(`${source}: entries[${index}].files must be a string array`);
  }
  if (typeof rec.status !== "string" || !VALID_STATUSES.has(rec.status)) {
    throw new Error(`${source}: entries[${index}].status must be one of ${[...VALID_STATUSES].join(", ")}`);
  }
  if (typeof rec.contractHash !== "string") {
    throw new Error(`${source}: entries[${index}].contractHash must be a string`);
  }
  const verifiedEndpoints = Array.isArray(rec.verifiedEndpoints)
    ? rec.verifiedEndpoints.filter((ep): ep is string => typeof ep === "string")
    : undefined;
  let startCommand: string | undefined;
  if (rec.startCommand !== undefined) {
    if (typeof rec.startCommand !== "string" || !rec.startCommand.trim()) {
      throw new Error(`${source}: entries[${index}].startCommand must be a non-empty string`);
    }
    startCommand = rec.startCommand.trim();
  }
  let port: number | undefined;
  if (rec.port !== undefined) {
    if (typeof rec.port !== "number" || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) {
      throw new Error(`${source}: entries[${index}].port must be an integer between 1 and 65535`);
    }
    port = rec.port;
  }
  let healthPath: string | undefined;
  if (rec.healthPath !== undefined) {
    if (typeof rec.healthPath !== "string" || !rec.healthPath.trim()) {
      throw new Error(`${source}: entries[${index}].healthPath must be a non-empty string`);
    }
    const trimmedHealth = rec.healthPath.trim();
    healthPath = trimmedHealth.startsWith("/") ? trimmedHealth : `/${trimmedHealth}`;
  }

  return {
    service: rec.service.trim(),
    kind: rec.kind as EmulatorKind,
    provider: rec.provider as EmulatorProvider,
    baseUrlEnv: rec.baseUrlEnv,
    ...(typeof rec.docsUrl === "string" ? { docsUrl: rec.docsUrl } : {}),
    files: rec.files.map(normalizeRelPosix),
    status: rec.status as EmulatorVerificationStatus,
    contractHash: rec.contractHash,
    ...(typeof rec.verifiedAt === "string" ? { verifiedAt: rec.verifiedAt } : {}),
    ...(verifiedEndpoints ? { verifiedEndpoints } : {}),
    ...(typeof rec.capturesDir === "string" ? { capturesDir: normalizeRelPosix(rec.capturesDir) } : {}),
    ...(typeof rec.notes === "string" ? { notes: rec.notes } : {}),
    ...(startCommand ? { startCommand } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(healthPath ? { healthPath } : {}),
  };
}

function normalizeOptionalStringList(
  raw: unknown,
  fieldName: string,
  source: string,
  transform: (item: string) => string,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new Error(`${source}: ${fieldName} must be a string array`);
  }
  const normalized = [...new Set(raw.map((item) => transform(item.trim())).filter(Boolean))].sort();
  return normalized.length > 0 ? normalized : undefined;
}

/** Load and validate `emulators/manifest.json` (returning an empty manifest if absent). */
export function loadManifest(root: string, manifestPath = DEFAULT_MANIFEST_PATH): EmulatorManifest {
  const fullPath = path.resolve(root, manifestPath);
  if (!fs.existsSync(fullPath)) {
    return { version: 1, entries: [] };
  }
  const raw: unknown = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${manifestPath}: manifest must be a JSON object`);
  }
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) {
    throw new Error(`${manifestPath}: unsupported manifest version ${String(rec.version)}`);
  }
  if (!Array.isArray(rec.entries)) {
    throw new Error(`${manifestPath}: entries must be an array`);
  }
  const ignoreHosts = normalizeOptionalStringList(rec.ignoreHosts, "ignoreHosts", manifestPath, (h) => h.toLowerCase());
  const ignoreDirs = normalizeOptionalStringList(rec.ignoreDirs, "ignoreDirs", manifestPath, normalizeRelPosix);
  return {
    version: 1,
    entries: rec.entries.map((entry, idx) => validateEntry(entry, idx, manifestPath)),
    ...(ignoreHosts ? { ignoreHosts } : {}),
    ...(ignoreDirs ? { ignoreDirs } : {}),
  };
}

/** Atomically write `emulators/manifest.json` with deterministically sorted entries. */
export function saveManifest(root: string, manifest: EmulatorManifest, manifestPath = DEFAULT_MANIFEST_PATH): string {
  const fullPath = path.resolve(root, manifestPath);
  const ignoreHosts = manifest.ignoreHosts
    ? [...new Set(manifest.ignoreHosts.map((h) => h.trim().toLowerCase()).filter(Boolean))].sort()
    : undefined;
  const ignoreDirs = manifest.ignoreDirs
    ? [...new Set(manifest.ignoreDirs.map((d) => normalizeRelPosix(d.trim())).filter(Boolean))].sort()
    : undefined;
  const sorted: EmulatorManifest = {
    version: 1,
    entries: [...manifest.entries].sort((a, b) => a.service.localeCompare(b.service)),
    ...(ignoreHosts && ignoreHosts.length > 0 ? { ignoreHosts } : {}),
    ...(ignoreDirs && ignoreDirs.length > 0 ? { ignoreDirs } : {}),
  };
  saveJsonAtomic(fullPath, sorted);
  return fullPath;
}

/** Return a new manifest with `entry` inserted or replacing the existing entry for `entry.service`. */
export function upsertManifestEntry(manifest: EmulatorManifest, entry: EmulatorEntry): EmulatorManifest {
  const filtered = manifest.entries.filter((e) => e.service !== entry.service);
  filtered.push(entry);
  filtered.sort((a, b) => a.service.localeCompare(b.service));
  return {
    version: 1,
    entries: filtered,
    ...(manifest.ignoreHosts ? { ignoreHosts: manifest.ignoreHosts } : {}),
    ...(manifest.ignoreDirs ? { ignoreDirs: manifest.ignoreDirs } : {}),
  };
}

function resolveSafeContractPath(resolvedRoot: string, rel: string): string {
  if (path.isAbsolute(rel)) {
    throw new Error(`Emulator contract file must be relative to project root: ${rel}`);
  }
  const canonicalRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const abs = path.resolve(canonicalRoot, rel);
  const relative = path.relative(canonicalRoot, abs);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Emulator contract file escapes project root: ${rel}`);
  }
  if (fs.existsSync(abs)) {
    const realAbs = fs.realpathSync(abs);
    const realRel = path.relative(canonicalRoot, realAbs);
    if (realRel === "" || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`Emulator contract file escapes project root via symlink: ${rel}`);
    }
    return realAbs;
  }
  const lstat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (lstat?.isSymbolicLink()) {
    const target = path.resolve(path.dirname(abs), fs.readlinkSync(abs));
    const targetRel = path.relative(canonicalRoot, target);
    if (targetRel === "" || targetRel.startsWith("..") || path.isAbsolute(targetRel)) {
      throw new Error(`Emulator contract file escapes project root via symlink: ${rel}`);
    }
  }
  return abs;
}

function inspectContractFiles(
  root: string,
  files: readonly string[],
): { readonly contractHash: string; readonly missingFiles: readonly string[] } {
  const resolvedRoot = path.resolve(root);
  const hash = createHash("sha256");
  hash.update("vibestack-emulator-contract-v1\0");
  const normalized = [...new Set(files.map(normalizeRelPosix))].sort();
  const missingFiles: string[] = [];
  for (const rel of normalized) {
    const abs = resolveSafeContractPath(resolvedRoot, rel);
    hash.update(`F:${rel}\0`);
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      hash.update(fs.readFileSync(abs));
    } else {
      missingFiles.push(rel);
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return { contractHash: hash.digest("hex"), missingFiles };
}

/** Compute deterministic SHA-256 hash over an emulator's source/fixture files relative to `root`. */
export function computeContractHash(root: string, files: readonly string[]): string {
  return inspectContractFiles(root, files).contractHash;
}

/**
 * Resolve every manifest entry against current files on disk.
 * Any `"verified"` entry whose current `contractHash` differs from its stored `contractHash`
 * (or whose referenced files are missing) automatically resolves to `"stale"`.
 */
export function resolveManifestStatus(
  root: string,
  manifest: EmulatorManifest,
  manifestPath = DEFAULT_MANIFEST_PATH,
): ResolvedManifestStatus {
  const fullPath = path.resolve(root, manifestPath);
  const exists = fs.existsSync(fullPath);

  let verified = 0;
  let unverified = 0;
  let stale = 0;

  const entries: ResolvedEmulatorEntry[] = manifest.entries.map((entry) => {
    const { contractHash: currentContractHash, missingFiles } = inspectContractFiles(root, entry.files);

    let effectiveStatus: EmulatorVerificationStatus = entry.status;
    let reason: string | undefined;

    if (entry.status === "verified") {
      if (entry.files.length === 0) {
        effectiveStatus = "unverified";
        reason = "no emulator files listed in manifest";
      } else if (missingFiles.length > 0) {
        effectiveStatus = "stale";
        reason = `missing emulator files: ${missingFiles.join(", ")}`;
      } else if (entry.contractHash !== currentContractHash) {
        effectiveStatus = "stale";
        reason = "contractHash changed since last verification";
      }
    } else if (entry.status === "unverified") {
      reason = "unverified against real API";
    } else if (entry.status === "stale") {
      reason = "marked stale; re-verify against real API";
    }

    if (effectiveStatus === "verified") verified += 1;
    else if (effectiveStatus === "unverified") unverified += 1;
    else stale += 1;

    return {
      ...entry,
      currentContractHash,
      effectiveStatus,
      missingFiles,
      ...(reason ? { reason } : {}),
    };
  });

  return {
    manifestPath: normalizeRelPosix(manifestPath),
    exists,
    entries,
    summary: {
      total: entries.length,
      verified,
      unverified,
      stale,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. External service codebase auditor
// ---------------------------------------------------------------------------

/** Single external-service reference discovered in source code. */
export interface ExternalServiceReference {
  readonly kind: "url" | "env" | "sdk" | "http-client";
  readonly service: string;
  readonly value: string;
  readonly file: string;
  readonly line: number;
}

/** Aggregated external service finding cross-referenced against `emulators/manifest.json`. */
export interface AuditedExternalService {
  readonly service: string;
  readonly covered: boolean;
  readonly manifestEntry?: ResolvedEmulatorEntry;
  readonly references: readonly ExternalServiceReference[];
}

/** Full result returned by {@link auditExternalServices}. */
export interface ExternalServiceAudit {
  readonly ok: boolean;
  readonly root: string;
  readonly scannedFiles: number;
  readonly manifest: ResolvedManifestStatus;
  readonly services: readonly AuditedExternalService[];
  readonly covered: readonly AuditedExternalService[];
  readonly uncovered: readonly AuditedExternalService[];
  readonly httpClients: readonly ExternalServiceReference[];
  readonly warnings: readonly string[];
}

/** Options for {@link auditExternalServices}. */
export interface AuditExternalServicesOptions {
  readonly manifestPath?: string;
  /** Override directories to scan (relative to `root`). Defaults to workspace `src/` directories. */
  readonly scanDirs?: readonly string[];
  /** Additional hostnames (exact or `*.domain`) to ignore beyond `manifest.ignoreHosts`. */
  readonly ignoreHosts?: readonly string[];
  /** Additional relative directories to ignore beyond `manifest.ignoreDirs`. */
  readonly ignoreDirs?: readonly string[];
}

const KNOWN_SDK_TO_SERVICE: Readonly<Record<string, string>> = {
  openai: "openai",
  "@anthropic-ai/sdk": "anthropic",
  "@google/genai": "google-ai",
  "@google/generative-ai": "google-ai",
  stripe: "stripe",
  "@slack/web-api": "slack",
  "@slack/bolt": "slack",
  cartesia: "cartesia",
  "@cartesia/cartesia-js": "cartesia",
  "google-maps": "google-maps",
  "@googlemaps/google-maps-services-js": "google-maps",
  googleapis: "google",
  twilio: "twilio",
  resend: "resend",
  "@sendgrid/mail": "sendgrid",
  elevenlabs: "elevenlabs",
  "@elevenlabs/elevenlabs-js": "elevenlabs",
  "@deepgram/sdk": "deepgram",
  "livekit-server-sdk": "livekit",
  "livekit-client": "livekit",
  cloudflare: "cloudflare",
  "@linear/sdk": "linear",
  octokit: "github",
  grammy: "telegram",
  telegraf: "telegram",
  "node-telegram-bot-api": "telegram",
  "@clerk/backend": "clerk",
  "posthog-node": "posthog",
  "@sentry/node": "sentry",
  algoliasearch: "algolia",
  "@upstash/redis": "upstash",
  "firebase-admin": "firebase",
};

const KNOWN_HOST_TO_SERVICE: readonly [RegExp, string][] = [
  [/openai\.com$/i, "openai"],
  [/anthropic\.com$/i, "anthropic"],
  [/cerebras\.ai$/i, "cerebras"],
  [/stripe\.com$/i, "stripe"],
  [/slack\.com$/i, "slack"],
  [/telegram\.org$/i, "telegram"],
  [/cartesia\.ai$/i, "cartesia"],
  [/maps\.googleapis\.com$/i, "google-maps"],
  [/maps\.google\.com$/i, "google-maps"],
  [/connectivitycheck\.gstatic\.com$/i, "connectivity-check"],
  [/googleapis\.com$/i, "google"],
  [/twilio\.com$/i, "twilio"],
  [/resend\.com$/i, "resend"],
  [/elevenlabs\.io$/i, "elevenlabs"],
  [/deepgram\.com$/i, "deepgram"],
  [/cloudflare\.com$/i, "cloudflare"],
  [/github\.com$/i, "github"],
  [/linear\.app$/i, "linear"],
];

const IGNORED_URL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
  "example.com",
  "example.org",
  "example.net",
  "www.w3.org",
  "w3.org",
  "json-schema.org",
  "spdx.org",
  "developer.mozilla.org",
  "schemas.xmlsoap.org",
]);

const SKIP_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "gen",
  ".git",
  ".cache",
  ".spec-cache",
  ".studio",
  "coverage",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "out",
  "cache",
  "broadcast",
  "lib",
  ".build",
  "DerivedData",
  ".gradle",
  "build",
]);
const SOURCE_FILE_RE = /\.(?:[mc]?ts|tsx|[mc]?jsx?|vibex?|rs|py|sol|swift|kt)$/;
const IMPORT_SPECIFIER_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;
const URL_LITERAL_RE = /["'`]((?:https?|wss?|grpcs?):\/\/[^\s"'`<>)]+)["'`]/g;
const ENV_PATTERN_RE = /\b([A-Z][A-Z0-9_]{1,40}_(?:API_KEY|BASE_URL|API_URL|SECRET_KEY|WEBHOOK_SECRET|ACCESS_TOKEN|BOT_TOKEN))\b/g;
const BASE_URL_ENV_RE = /_(?:BASE_URL|API_URL)$/;

const RUST_SDK_TO_SERVICE: Readonly<Record<string, string>> = {
  async_openai: "openai",
  anthropic_sdk: "anthropic",
  async_stripe: "stripe",
  octocrab: "github",
  slack_morphism: "slack",
  teloxide: "telegram",
};

const PYTHON_SDK_TO_SERVICE: Readonly<Record<string, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  "google.genai": "google-ai",
  stripe: "stripe",
  slack_sdk: "slack",
  twilio: "twilio",
  resend: "resend",
  boto3: "aws",
  botocore: "aws",
  github: "github",
  cartesia: "cartesia",
  elevenlabs: "elevenlabs",
  deepgram: "deepgram",
  sendgrid: "sendgrid",
};

const SWIFT_SDK_TO_SERVICE: Readonly<Record<string, string>> = {
  Stripe: "stripe",
  StripePaymentSheet: "stripe",
  OpenAI: "openai",
};

const KOTLIN_SDK_PREFIX_TO_SERVICE: readonly [string, string][] = [
  ["com.stripe", "stripe"],
  ["com.openai", "openai"],
  ["software.amazon.awssdk", "aws"],
];

const RUST_HTTP_CLIENTS = new Set(["reqwest", "ureq", "hyper", "hyper_util", "tonic", "tokio_tungstenite", "isahc", "surf"]);
const PYTHON_HTTP_CLIENTS = new Set(["httpx", "aiohttp", "requests", "urllib3", "websockets", "grpc", "grpcio"]);

function inferPythonOutboundClient(modPath: string, imported?: string): string | undefined {
  if (modPath === "urllib.request" || modPath.startsWith("urllib.request.")) return "urllib.request";
  if (modPath === "urllib" && imported && /\brequest\b/.test(imported)) return "urllib.request";
  const top = modPath.split(".")[0]!;
  if (PYTHON_HTTP_CLIENTS.has(top)) return top;
  return undefined;
}

const RUST_USE_OR_EXTERN_RE = /\b(?:use|extern\s+crate)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const RUST_QUALIFIED_HTTP_RE = /\b(reqwest|ureq|hyper|hyper_util|tonic|tokio_tungstenite|isahc|surf)::/g;
const PY_FROM_IMPORT_RE = /^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/;
const PY_IMPORT_RE = /^\s*import\s+(.+)$/;
const SWIFT_IMPORT_RE = /^\s*(?:@testable\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][A-Za-z0-9_]*)/;
const SWIFT_HTTP_RE = /\b(URLSession)\b/g;
const KOTLIN_IMPORT_RE = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.*]*)/;
const KOTLIN_HTTP_RE = /\b(OkHttpClient)\b/g;

function normalizeServiceSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll("_", "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function inferServiceFromSdk(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return undefined;
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
  if (Object.hasOwn(KNOWN_SDK_TO_SERVICE, pkgName)) return KNOWN_SDK_TO_SERVICE[pkgName];
  if (pkgName.startsWith("@aws-sdk/")) return "aws";
  if (pkgName.startsWith("@octokit/")) return "github";
  return undefined;
}

function inferServiceFromRustCrate(crateName: string): string | undefined {
  if (Object.hasOwn(RUST_SDK_TO_SERVICE, crateName)) return RUST_SDK_TO_SERVICE[crateName];
  if (crateName.startsWith("aws_sdk_")) return "aws";
  return undefined;
}

function inferServiceFromPythonModule(modPath: string): string | undefined {
  if (Object.hasOwn(PYTHON_SDK_TO_SERVICE, modPath)) return PYTHON_SDK_TO_SERVICE[modPath];
  const segments = modPath.split(".");
  if (segments.length >= 2) {
    const two = `${segments[0]}.${segments[1]}`;
    if (Object.hasOwn(PYTHON_SDK_TO_SERVICE, two)) return PYTHON_SDK_TO_SERVICE[two];
  }
  const top = segments[0]!;
  if (Object.hasOwn(PYTHON_SDK_TO_SERVICE, top)) return PYTHON_SDK_TO_SERVICE[top];
  return undefined;
}

function inferServiceFromKotlinImport(importPath: string): string | undefined {
  for (const [prefix, service] of KOTLIN_SDK_PREFIX_TO_SERVICE) {
    if (importPath === prefix || importPath.startsWith(`${prefix}.`)) return service;
  }
  return undefined;
}

function inferHttpClientFromKotlinImport(importPath: string): string | undefined {
  if (importPath === "okhttp3" || importPath.startsWith("okhttp3.")) return "okhttp3";
  if (importPath === "io.ktor.client" || importPath.startsWith("io.ktor.client.")) return "ktor";
  if (importPath === "retrofit2" || importPath.startsWith("retrofit2.")) return "retrofit2";
  return undefined;
}

const SKIP_FIXTURE_FILE_RE = /\.(?:meta|stories)\.[mc]?[tj]sx?$/i;

function isReservedRfc2606Host(lowerHost: string): boolean {
  return (
    lowerHost === "invalid" ||
    lowerHost.endsWith(".invalid") ||
    lowerHost === "example" ||
    lowerHost.endsWith(".example") ||
    lowerHost === "example.com" ||
    lowerHost.endsWith(".example.com") ||
    lowerHost === "example.org" ||
    lowerHost.endsWith(".example.org") ||
    lowerHost === "example.net" ||
    lowerHost.endsWith(".example.net") ||
    lowerHost === "test" ||
    lowerHost.endsWith(".test") ||
    lowerHost === "localhost" ||
    lowerHost.endsWith(".localhost") ||
    lowerHost.endsWith(".local")
  );
}

function isIgnoredHost(lowerHost: string, ignoreHosts: readonly string[]): boolean {
  for (const pattern of ignoreHosts) {
    const clean = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
    if (!clean) continue;
    if (lowerHost === clean || lowerHost.endsWith(`.${clean}`)) return true;
  }
  return false;
}

function isIgnoredDir(relPath: string, ignoreDirs: readonly string[]): boolean {
  const norm = normalizeRelPosix(relPath);
  for (const dir of ignoreDirs) {
    if (norm === dir || norm.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function inferServiceFromHost(hostname: string, pathname: string, ignoreHosts: readonly string[]): string | undefined {
  const lower = hostname.toLowerCase();
  if (IGNORED_URL_HOSTS.has(lower) || isReservedRfc2606Host(lower) || isIgnoredHost(lower, ignoreHosts)) return undefined;
  if (lower === "maps.googleapis.com" || (lower.endsWith("googleapis.com") && pathname.includes("/maps"))) {
    return "google-maps";
  }
  for (const [regex, service] of KNOWN_HOST_TO_SERVICE) {
    if (regex.test(lower)) return service;
  }
  const labels = lower.split(".").filter(Boolean);
  if (labels.length >= 2) {
    const core = labels[labels.length - 2]!;
    if (core && core !== "co" && core !== "com") return normalizeServiceSlug(core);
  }
  return normalizeServiceSlug(lower);
}

function inferServiceFromEnv(envVar: string): string {
  const stripped = envVar
    .replace(/^(?:VITE|NEXT_PUBLIC|PUBLIC)_/, "")
    .replace(
      /_(?:API_KEY|BASE_URL|API_URL|SECRET_KEY|WEBHOOK_SECRET|ACCESS_TOKEN|BOT_TOKEN)$/,
      "",
    );
  return normalizeServiceSlug(stripped);
}

function parsePnpmWorkspaceGlobs(root: string): { readonly includes: string[]; readonly excludes: string[] } | undefined {
  const wsFile = path.join(root, "pnpm-workspace.yaml");
  if (!fs.existsSync(wsFile)) return undefined;
  const content = fs.readFileSync(wsFile, "utf8");
  const includes: string[] = [];
  const excludes: string[] = [];
  let inPackages = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, "");
    if (!noComment.trim()) continue;
    if (/^\s*packages\s*:\s*$/.test(noComment)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!/^\s/.test(noComment)) {
        inPackages = false;
        continue;
      }
      const itemMatch = /^\s*-\s*(.+?)\s*$/.exec(noComment);
      if (!itemMatch) continue;
      let val = itemMatch[1]!.trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1);
      }
      val = val.trim();
      if (!val) continue;
      if (val.startsWith("!")) excludes.push(normalizeRelPosix(val.slice(1)));
      else includes.push(normalizeRelPosix(val));
    }
  }
  return includes.length > 0 ? { includes, excludes } : undefined;
}

function expandWorkspacePattern(root: string, pattern: string): string[] {
  const clean = normalizeRelPosix(pattern);
  if (!clean) return [];
  if (!clean.includes("*") && !clean.includes("?") && !clean.includes("[")) {
    const full = path.join(root, clean);
    return fs.statSync(full, { throwIfNoEntry: false })?.isDirectory() ? [clean] : [];
  }
  const results: string[] = [];
  try {
    for (const match of fs.globSync(clean, { cwd: root })) {
      const norm = normalizeRelPosix(match);
      if (!norm) continue;
      if (norm.split("/").some((seg) => SKIP_DIR_NAMES.has(seg))) continue;
      if (fs.statSync(path.join(root, norm), { throwIfNoEntry: false })?.isDirectory()) {
        results.push(norm);
      }
    }
  } catch {
    return [];
  }
  return results.sort();
}

export function readPnpmWorkspaceDirs(root: string): string[] | undefined {
  const ws = parsePnpmWorkspaceGlobs(root);
  if (!ws) return undefined;
  const excluded = new Set<string>();
  for (const pat of ws.excludes) {
    for (const expanded of expandWorkspacePattern(root, pat)) excluded.add(expanded);
  }
  const isExcluded = (pkgDir: string): boolean => {
    if (excluded.has(pkgDir)) return true;
    for (const ex of excluded) {
      if (pkgDir.startsWith(`${ex}/`)) return true;
    }
    return false;
  };
  const dirs = new Set<string>();
  for (const pat of ws.includes) {
    for (const pkgDir of expandWorkspacePattern(root, pat)) {
      if (!isExcluded(pkgDir)) dirs.add(pkgDir);
    }
  }
  return [...dirs].sort();
}

function parseFoundrySrcDir(root: string): string {
  const foundryPath = path.join(root, "foundry.toml");
  if (!fs.existsSync(foundryPath)) return "src";
  try {
    const text = fs.readFileSync(foundryPath, "utf8");
    const match = /^\s*src\s*=\s*["']([^"']+)["']/m.exec(text);
    if (match?.[1]?.trim()) return normalizeRelPosix(match[1].trim());
  } catch { /* ignore unreadable foundry.toml */ }
  return "src";
}

function parseGradleIncludedModules(root: string): string[] {
  const modules: string[] = [];
  for (const name of ["settings.gradle.kts", "settings.gradle"]) {
    const filePath = path.join(root, name);
    if (!fs.existsSync(filePath)) continue;
    try {
      const text = fs.readFileSync(filePath, "utf8");
      // A commented-out include declares no module; drop block and line
      // comments (outside quotes) before scanning for include calls.
      const uncommented = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split(/\r?\n/)
        .map((line) => {
          let quote: string | undefined;
          for (let i = 0; i < line.length; i += 1) {
            const ch = line[i]!;
            if (quote) {
              if (ch === quote) quote = undefined;
            } else if (ch === '"' || ch === "'") quote = ch;
            else if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
          }
          return line;
        })
        .join("\n");
      for (const callMatch of uncommented.matchAll(/\binclude\s*(?:\(([^)]*)\)|([^\r\n]+))/g)) {
        const argList = callMatch[1] ?? callMatch[2] ?? "";
        for (const strMatch of argList.matchAll(/["']([^"']+)["']/g)) {
          const raw = strMatch[1]!.trim().replace(/^:+/, "");
          if (!raw) continue;
          const rel = normalizeRelPosix(raw.replaceAll(":", "/"));
          if (rel && !rel.startsWith("..")) modules.push(rel);
        }
      }
    } catch { /* ignore unreadable settings.gradle */ }
  }
  return [...new Set(modules)];
}

function hasDirectPythonFiles(dirPath: string): boolean {
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".py")) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function discoverSrcDirs(root: string, ignoreDirs: readonly string[]): string[] {
  const dirs = new Set<string>();
  const candidate = (rel: string): void => {
    const norm = normalizeRelPosix(rel);
    if (!norm || isIgnoredDir(norm, ignoreDirs)) return;
    const full = path.join(root, norm);
    if (fs.statSync(full, { throwIfNoEntry: false })?.isDirectory()) dirs.add(norm);
  };
  const addPolyglotDirCandidates = (baseRel: string): void => {
    const prefix = baseRel ? `${normalizeRelPosix(baseRel)}/` : "";
    const absBase = baseRel ? path.join(root, baseRel) : root;
    if (!fs.statSync(absBase, { throwIfNoEntry: false })?.isDirectory()) return;

    const before = dirs.size;
    if (fs.existsSync(path.join(absBase, "foundry.toml"))) {
      candidate(`${prefix}${parseFoundrySrcDir(absBase)}`);
    } else {
      candidate(`${prefix}src`);
    }
    candidate(`${prefix}Sources`);
    candidate(`${prefix}app/src/main/kotlin`);
    candidate(`${prefix}app/src/main/java`);
    candidate(`${prefix}src/main/kotlin`);
    candidate(`${prefix}src/main/java`);
    candidate(`${prefix}src/main`);

    if (fs.existsSync(path.join(absBase, "Cargo.toml"))) {
      try {
        const cargoText = fs.readFileSync(path.join(absBase, "Cargo.toml"), "utf8");
        const members = parseTomlStringArray(cargoText, /^\[workspace\]$/i, "members");
        for (const pat of members) {
          for (const memberDir of expandWorkspacePattern(absBase, pat)) {
            const relMember = `${prefix}${memberDir}`;
            if (isIgnoredDir(relMember, ignoreDirs)) continue;
            candidate(`${relMember}/src`);
          }
        }
      } catch { /* ignore */ }
    }

    if (fs.existsSync(path.join(absBase, "pyproject.toml"))) {
      try {
        const pyText = fs.readFileSync(path.join(absBase, "pyproject.toml"), "utf8");
        for (const pkg of [
          ...parseTomlStringArray(pyText, /^\[tool\.hatch\.build\.targets\.wheel\]$/i, "packages"),
          ...parseTomlStringArray(pyText, /^\[tool\.setuptools(?:\.packages(?:\.find)?)?\]$/i, "packages"),
          ...parseTomlStringArray(pyText, /^\[tool\.setuptools\.packages\.find\]$/i, "where"),
        ]) {
          candidate(`${prefix}${pkg}`);
        }
      } catch { /* ignore */ }
      try {
        for (const entry of fs.readdirSync(absBase, { withFileTypes: true })) {
          if (!entry.isDirectory() || SKIP_DIR_NAMES.has(entry.name)) continue;
          if (entry.name === "test" || entry.name === "tests" || entry.name === "spec" || entry.name === "emulators") continue;
          if (fs.existsSync(path.join(absBase, entry.name, "__init__.py"))) {
            candidate(`${prefix}${entry.name}`);
          }
        }
      } catch { /* ignore */ }
    }

    if (dirs.size === before && baseRel && hasDirectPythonFiles(absBase)) {
      candidate(baseRel);
    }
  };

  addPolyglotDirCandidates("");

  try {
    const cfg = loadConfig(root);
    for (const ownerDir of Object.values(cfg.spec.owners)) {
      addPolyglotDirCandidates(ownerDir);
    }
  } catch { /* ignore invalid vibestack.json during audit */ }

  for (const gradleMod of parseGradleIncludedModules(root)) {
    candidate(`${gradleMod}/src/main`);
  }

  const wsDirs = readPnpmWorkspaceDirs(root);
  if (wsDirs) {
    for (const pkgDir of wsDirs) {
      if (!isIgnoredDir(pkgDir, ignoreDirs)) candidate(`${pkgDir}/src`);
    }
  } else {
    for (const group of ["apps", "packages"]) {
      const groupPath = path.join(root, group);
      if (!fs.statSync(groupPath, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const entry of fs.readdirSync(groupPath, { withFileTypes: true })) {
        if (entry.isDirectory()) candidate(`${group}/${entry.name}/src`);
      }
    }
  }
  return [...dirs].sort();
}

function walkSourceFiles(root: string, relDir: string, ignoreDirs: readonly string[], out: string[]): void {
  const normDir = normalizeRelPosix(relDir);
  if (isIgnoredDir(normDir, ignoreDirs)) return;
  const fullDir = path.resolve(root, normDir);
  if (!fs.existsSync(fullDir)) return;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const childRel = normalizeRelPosix(path.posix.join(normDir, entry.name));
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "tests" || entry.name === "__tests__") continue;
      if (isIgnoredDir(childRel, ignoreDirs)) continue;
      walkSourceFiles(root, childRel, ignoreDirs, out);
    } else if (
      entry.isFile() &&
      SOURCE_FILE_RE.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !SKIP_FIXTURE_FILE_RE.test(entry.name)
    ) {
      out.push(childRel);
    }
  }
}

function isPythonDocstringPrefix(prefixOut: string): boolean {
  const trimmed = prefixOut.trim();
  return trimmed === "" || /^[rRuUbBfF]{1,2}$/.test(trimmed);
}

function stripPythonCommentsPreservingLines(content: string): string[] {
  const rawLines = content.split(/\r?\n/);
  const result: string[] = [];
  let tripleQuote: '"""' | "'''" | undefined;
  let tripleIsDocstring = false;
  let tripleIsRaw = false;

  for (const rawLine of rawLines) {
    let out = "";
    let singleQuote: '"' | "'" | undefined;
    let singleIsRaw = false;
    let escaped = false;

    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;

      if (tripleQuote) {
        if (escaped) {
          escaped = false;
          if (!tripleIsDocstring) out += ch;
          continue;
        }
        if (!tripleIsRaw && ch === "\\") {
          escaped = true;
          if (!tripleIsDocstring) out += ch;
          continue;
        }
        if (rawLine.startsWith(tripleQuote, i)) {
          if (!tripleIsDocstring) out += tripleQuote;
          else out += " ";
          i += 2;
          tripleQuote = undefined;
          tripleIsDocstring = false;
          tripleIsRaw = false;
          continue;
        }
        if (!tripleIsDocstring) out += ch;
        continue;
      }

      if (singleQuote) {
        out += ch;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (!singleIsRaw && ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === singleQuote) {
          singleQuote = undefined;
          singleIsRaw = false;
        }
        continue;
      }

      if (ch === "#") {
        break;
      }

      if ((ch === '"' || ch === "'") && rawLine.startsWith(ch.repeat(3), i)) {
        const prevSlice = rawLine.slice(Math.max(0, i - 2), i);
        const isRaw = /[rR]$/.test(prevSlice) || /[rR][bBfFuU]$/.test(prevSlice);
        tripleQuote = (ch === '"' ? '"""' : "'''");
        tripleIsDocstring = isPythonDocstringPrefix(out);
        tripleIsRaw = isRaw;
        if (tripleIsDocstring) {
          out = "";
        } else {
          out += tripleQuote;
        }
        i += 2;
        continue;
      }

      if (ch === '"' || ch === "'") {
        const prevSlice = rawLine.slice(Math.max(0, i - 2), i);
        singleIsRaw = /[rR]$/.test(prevSlice) || /[rR][bBfFuU]$/.test(prevSlice);
        singleQuote = ch;
        out += ch;
        continue;
      }

      out += ch;
    }
    result.push(out);
  }
  return result;
}

function matchRustRawStringStart(line: string, idx: number): { hashes: number; quoteIdx: number } | undefined {
  const ch = line[idx];
  if (ch !== "r") return undefined;
  if (idx > 0 && /[A-Za-z0-9_]/.test(line[idx - 1]!)) {
    const prev = line[idx - 1];
    const beforePrev = idx > 1 ? line[idx - 2] : undefined;
    if (!((prev === "b" || prev === "c") && (!beforePrev || !/[A-Za-z0-9_]/.test(beforePrev)))) {
      return undefined;
    }
  }
  let j = idx + 1;
  while (j < line.length && line[j] === "#") j += 1;
  if (line[j] === '"') {
    return { hashes: j - idx - 1, quoteIdx: j };
  }
  return undefined;
}

function matchCharLiteralEnd(line: string, idx: number): number | undefined {
  if (line[idx] !== "'") return undefined;
  const next = line[idx + 1];
  if (!next || next === "'") return undefined;
  if (next === "\\") {
    if (line[idx + 2] === "u" && line[idx + 3] === "{") {
      const closeBrace = line.indexOf("}", idx + 4);
      if (closeBrace > 0 && line[closeBrace + 1] === "'") return closeBrace + 1;
    }
    if (line[idx + 2] === "x" && line[idx + 5] === "'") return idx + 5;
    if (line[idx + 2] && line[idx + 3] === "'") return idx + 3;
    return undefined;
  }
  if (line[idx + 2] === "'") return idx + 2;
  return undefined;
}

function stripNestedCStyleCommentsPreservingLines(content: string, ext: string): string[] {
  const rawLines = content.split(/\r?\n/);
  const result: string[] = [];
  let blockDepth = 0;
  let rustRawHashes: number | undefined;
  let tripleDoubleQuote = false;
  const isRust = ext === ".rs";
  const isSwiftOrKotlin = ext === ".swift" || ext === ".kt";

  for (const rawLine of rawLines) {
    let out = "";
    let inDoubleQuote = false;
    let escaped = false;

    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      const next = rawLine[i + 1];

      if (blockDepth > 0) {
        if (ch === "/" && next === "*") {
          blockDepth += 1;
          i += 1;
        } else if (ch === "*" && next === "/") {
          blockDepth -= 1;
          i += 1;
          if (blockDepth === 0) out += " ";
        }
        continue;
      }

      if (rustRawHashes !== undefined) {
        out += ch;
        if (ch === '"') {
          let matched = true;
          for (let h = 0; h < rustRawHashes; h += 1) {
            if (rawLine[i + 1 + h] !== "#") {
              matched = false;
              break;
            }
          }
          if (matched) {
            out += "#".repeat(rustRawHashes);
            i += rustRawHashes;
            rustRawHashes = undefined;
          }
        }
        continue;
      }

      if (tripleDoubleQuote) {
        out += ch;
        if (rawLine.startsWith('"""', i)) {
          out += '""';
          i += 2;
          tripleDoubleQuote = false;
        }
        continue;
      }

      if (inDoubleQuote) {
        out += ch;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inDoubleQuote = false;
        }
        continue;
      }

      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        i += 1;
        out += " ";
        continue;
      }

      if (isRust && ch === "r") {
        const rawStart = matchRustRawStringStart(rawLine, i);
        if (rawStart) {
          out += rawLine.slice(i, rawStart.quoteIdx + 1);
          i = rawStart.quoteIdx;
          rustRawHashes = rawStart.hashes;
          continue;
        }
      }

      if (isSwiftOrKotlin && rawLine.startsWith('"""', i)) {
        out += '"""';
        i += 2;
        tripleDoubleQuote = true;
        continue;
      }

      if (ch === '"') {
        inDoubleQuote = true;
        out += ch;
        continue;
      }

      if (ch === "'" && (isRust || ext === ".kt")) {
        const end = matchCharLiteralEnd(rawLine, i);
        if (end !== undefined) {
          out += rawLine.slice(i, end + 1);
          i = end;
          continue;
        }
      }

      out += ch;
    }
    result.push(out);
  }
  return result;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "await",
  "yield",
  "else",
  "do",
  "new",
  "export",
  "default",
]);

/** Strip line and block comments (and Python docstrings) while preserving 1-to-1 line numbers. */
export function stripCommentsPreservingLines(content: string, ext = ".ts"): string[] {
  const lowerExt = ext.toLowerCase();
  if (lowerExt === ".py") return stripPythonCommentsPreservingLines(content);
  if (lowerExt === ".rs" || lowerExt === ".swift" || lowerExt === ".kt") {
    return stripNestedCStyleCommentsPreservingLines(content, lowerExt);
  }

  let out = "";
  let state: "code" | "line-comment" | "block-comment" | "single" | "double" | "template" | "regex" = "code";
  let inRegexCharClass = false;
  let braceDepth = 0;
  const templateDepths: number[] = [];
  let canStartRegex = true;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    const next = content[i + 1];

    if (state === "line-comment") {
      if (ch === "\n") {
        out += "\n";
        state = "code";
      }
      continue;
    }

    if (state === "block-comment") {
      if (ch === "*" && next === "/") {
        out += " ";
        i += 1;
        state = "code";
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }

    if (state === "single" || state === "double" || state === "template") {
      if (ch === "\\" && i + 1 < content.length) {
        if (next === "\r" && content[i + 2] === "\n") {
          out += "\\\n";
          i += 2;
        } else {
          out += ch + next;
          i += 1;
        }
        continue;
      }
      if (state === "template") {
        if (ch === "`") {
          out += ch;
          state = "code";
          canStartRegex = false;
          continue;
        }
        if (ch === "$" && next === "{") {
          out += "${";
          i += 1;
          templateDepths.push(braceDepth);
          braceDepth += 1;
          state = "code";
          canStartRegex = true;
          continue;
        }
      } else {
        const delim = state === "single" ? "'" : '"';
        if (ch === delim) {
          out += ch;
          state = "code";
          canStartRegex = false;
          continue;
        }
        if (ch === "\n") {
          out += "\n";
          state = "code";
          canStartRegex = true;
          continue;
        }
      }
      if (ch !== "\r") out += ch;
      continue;
    }

    if (state === "regex") {
      if (ch === "\\" && i + 1 < content.length && next !== "\n" && next !== "\r") {
        out += ch + next;
        i += 1;
        continue;
      }
      if (ch === "[") {
        inRegexCharClass = true;
        out += ch;
        continue;
      }
      if (ch === "]") {
        inRegexCharClass = false;
        out += ch;
        continue;
      }
      if (ch === "/" && !inRegexCharClass) {
        out += ch;
        state = "code";
        canStartRegex = false;
        continue;
      }
      if (ch === "\n") {
        inRegexCharClass = false;
        out += "\n";
        state = "code";
        canStartRegex = true;
        continue;
      }
      if (ch !== "\r") out += ch;
      continue;
    }

    if (ch === "\r") continue;
    if (ch === "/" && next === "/") {
      state = "line-comment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block-comment";
      out += " ";
      i += 1;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      state = "regex";
      inRegexCharClass = false;
      out += ch;
      continue;
    }
    if (ch === "'") {
      state = "single";
      out += ch;
      continue;
    }
    if (ch === '"') {
      state = "double";
      out += ch;
      continue;
    }
    if (ch === "`") {
      state = "template";
      out += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      out += ch;
      canStartRegex = true;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      out += ch;
      if (templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === braceDepth) {
        templateDepths.pop();
        state = "template";
      } else {
        canStartRegex = true;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[A-Za-z0-9_$]/.test(content[end]!)) end += 1;
      const word = content.slice(i, end);
      out += word;
      i = end - 1;
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < content.length && /[0-9A-Za-z_.]/.test(content[end]!)) end += 1;
      out += content.slice(i, end);
      i = end - 1;
      canStartRegex = false;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === ")" || ch === "]") {
      out += ch;
      canStartRegex = false;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      i += 1;
      canStartRegex = false;
      continue;
    }
    out += ch;
    canStartRegex = true;
  }

  return out.split("\n");
}

function entryCoversService(entry: ResolvedEmulatorEntry, service: string, refs: readonly ExternalServiceReference[]): boolean {
  const entrySlug = normalizeServiceSlug(entry.service);
  if (entrySlug === service) return true;
  if (entry.baseUrlEnv) {
    if (inferServiceFromEnv(entry.baseUrlEnv) === service) return true;
    for (const ref of refs) {
      if (ref.kind === "env" && ref.value === entry.baseUrlEnv) return true;
    }
  }
  return false;
}

/**
 * Scan workspace source files across TS/JS/VibeLang/Rust/Python/Solidity/Swift/Kotlin for external URLs,
 * `*_API_KEY`/`*_BASE_URL` env patterns, external SDK imports, and generic HTTP clients,
 * cross-referencing against `emulators/manifest.json` to flag uncovered external services.
 */
export function auditExternalServices(root: string, options?: AuditExternalServicesOptions): ExternalServiceAudit {
  const resolvedRoot = path.resolve(root);
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const manifestData = loadManifest(resolvedRoot, manifestPath);
  const resolvedManifest = resolveManifestStatus(resolvedRoot, manifestData, manifestPath);

  const ignoreHosts = [
    ...(manifestData.ignoreHosts ?? []),
    ...(options?.ignoreHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
  ];
  const ignoreDirs = [
    ...(manifestData.ignoreDirs ?? []),
    ...(options?.ignoreDirs ?? []).map((d) => normalizeRelPosix(d.trim())).filter(Boolean),
  ];

  const scanDirs = options?.scanDirs ? [...options.scanDirs] : discoverSrcDirs(resolvedRoot, ignoreDirs);
  const rawFiles: string[] = [];
  for (const dir of scanDirs) walkSourceFiles(resolvedRoot, dir, ignoreDirs, rawFiles);
  const files = [...new Set(rawFiles)].sort();

  const byService = new Map<string, ExternalServiceReference[]>();
  const httpClients: ExternalServiceReference[] = [];
  const fileHttpClients = new Map<string, Set<string>>();
  const fileServices = new Map<string, Set<string>>();
  const fileHasBaseUrlEnv = new Set<string>();

  const record = (ref: ExternalServiceReference): void => {
    const list = byService.get(ref.service) ?? [];
    if (!list.some((item) => item.kind === ref.kind && item.value === ref.value && item.file === ref.file && item.line === ref.line)) {
      list.push(ref);
      byService.set(ref.service, list);
    }
    let svcs = fileServices.get(ref.file);
    if (!svcs) {
      svcs = new Set();
      fileServices.set(ref.file, svcs);
    }
    svcs.add(ref.service);
  };

  const recordHttpClient = (client: string, value: string, file: string, line: number): void => {
    if (!httpClients.some((item) => item.service === client && item.file === file && item.line === line)) {
      httpClients.push({ kind: "http-client", service: client, value, file, line });
    }
    let set = fileHttpClients.get(file);
    if (!set) {
      set = new Set();
      fileHttpClients.set(file, set);
    }
    set.add(client);
  };

  for (const relFile of files) {
    const ext = path.extname(relFile).toLowerCase();
    const content = fs.readFileSync(path.join(resolvedRoot, relFile), "utf8");
    const lines = stripCommentsPreservingLines(content, ext);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!line.trim()) continue;
      const lineNo = i + 1;

      if (ext === ".rs") {
        if (line.includes("use ") || line.includes("extern ")) {
          RUST_USE_OR_EXTERN_RE.lastIndex = 0;
          for (const match of line.matchAll(RUST_USE_OR_EXTERN_RE)) {
            const crateName = match[1]!;
            const service = inferServiceFromRustCrate(crateName);
            if (service) record({ kind: "sdk", service, value: crateName, file: relFile, line: lineNo });
            if (RUST_HTTP_CLIENTS.has(crateName)) recordHttpClient(crateName, crateName, relFile, lineNo);
          }
        }
        if (line.includes("::")) {
          RUST_QUALIFIED_HTTP_RE.lastIndex = 0;
          for (const match of line.matchAll(RUST_QUALIFIED_HTTP_RE)) {
            const client = match[1]!;
            recordHttpClient(client, `${client}::`, relFile, lineNo);
          }
        }
      } else if (ext === ".py") {
        let effectiveLine = line;
        if (/^\s*(?:from\s+[A-Za-z0-9_.]+\s+import\b|import\s+)/.test(line)) {
          let openParens = (line.match(/\(/g)?.length ?? 0) - (line.match(/\)/g)?.length ?? 0);
          let needsContinuation = openParens > 0 || line.trimEnd().endsWith("\\");
          let nextIdx = i;
          const joinedParts = [line.trimEnd().replace(/\\$/, "")];
          while (needsContinuation && nextIdx + 1 < lines.length) {
            nextIdx += 1;
            const cont = lines[nextIdx]!;
            openParens += (cont.match(/\(/g)?.length ?? 0) - (cont.match(/\)/g)?.length ?? 0);
            joinedParts.push(cont.trim().replace(/\\$/, ""));
            needsContinuation = openParens > 0 || cont.trimEnd().endsWith("\\");
          }
          effectiveLine = joinedParts.join(" ").replace(/[()]/g, " ");
          i = nextIdx;
        }
        const fromMatch = PY_FROM_IMPORT_RE.exec(effectiveLine);
        if (fromMatch) {
          const modPath = fromMatch[1]!;
          const imported = fromMatch[2]!;
          let service = inferServiceFromPythonModule(modPath);
          if (!service && modPath === "google" && /\bgenai\b/.test(imported)) {
            service = "google-ai";
          }
          if (service) record({ kind: "sdk", service, value: modPath, file: relFile, line: lineNo });
          const pyClient = inferPythonOutboundClient(modPath, imported);
          if (pyClient) recordHttpClient(pyClient, modPath, relFile, lineNo);
        } else {
          const impMatch = PY_IMPORT_RE.exec(effectiveLine);
          if (impMatch) {
            for (const rawPart of impMatch[1]!.split(",")) {
              const modPath = rawPart.trim().split(/\s+as\s+/i, 1)[0]?.trim();
              if (!modPath) continue;
              const service = inferServiceFromPythonModule(modPath);
              if (service) record({ kind: "sdk", service, value: modPath, file: relFile, line: lineNo });
              const pyClient = inferPythonOutboundClient(modPath);
              if (pyClient) recordHttpClient(pyClient, modPath, relFile, lineNo);
            }
          }
        }
      } else if (ext === ".swift") {
        const swiftMatch = SWIFT_IMPORT_RE.exec(line);
        if (swiftMatch) {
          const mod = swiftMatch[1]!;
          if (Object.hasOwn(SWIFT_SDK_TO_SERVICE, mod)) {
            record({ kind: "sdk", service: SWIFT_SDK_TO_SERVICE[mod]!, value: mod, file: relFile, line: lineNo });
          }
        }
        if (line.includes("URLSession")) {
          SWIFT_HTTP_RE.lastIndex = 0;
          for (const match of line.matchAll(SWIFT_HTTP_RE)) {
            recordHttpClient("URLSession", match[1]!, relFile, lineNo);
          }
        }
      } else if (ext === ".kt") {
        const ktMatch = KOTLIN_IMPORT_RE.exec(line);
        if (ktMatch) {
          const impPath = ktMatch[1]!;
          const service = inferServiceFromKotlinImport(impPath);
          if (service) record({ kind: "sdk", service, value: impPath, file: relFile, line: lineNo });
          const httpClient = inferHttpClientFromKotlinImport(impPath);
          if (httpClient) recordHttpClient(httpClient, impPath, relFile, lineNo);
        }
        if (line.includes("OkHttpClient")) {
          KOTLIN_HTTP_RE.lastIndex = 0;
          for (const match of line.matchAll(KOTLIN_HTTP_RE)) {
            recordHttpClient("okhttp3", match[1]!, relFile, lineNo);
          }
        }
      } else if (line.includes("from") || line.includes("import") || line.includes("require")) {
        IMPORT_SPECIFIER_RE.lastIndex = 0;
        for (const match of line.matchAll(IMPORT_SPECIFIER_RE)) {
          const specifier = match[1]!;
          const service = inferServiceFromSdk(specifier);
          if (service) {
            record({ kind: "sdk", service, value: specifier, file: relFile, line: lineNo });
          }
        }
      }

      if (line.includes("://")) {
        URL_LITERAL_RE.lastIndex = 0;
        for (const match of line.matchAll(URL_LITERAL_RE)) {
          const rawUrl = match[1]!;
          const schemeEnd = rawUrl.indexOf("://");
          const authority = schemeEnd >= 0 ? rawUrl.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "" : "";
          if (!authority || /[{}$\\]/.test(authority)) continue;
          try {
            const parsed = new URL(rawUrl.replace(/\$\{[^}]+\}|\{[^}]*\}/g, "placeholder"));
            const service = inferServiceFromHost(parsed.hostname, parsed.pathname, ignoreHosts);
            if (service) {
              record({ kind: "url", service, value: rawUrl, file: relFile, line: lineNo });
            }
          } catch {
            // Skip invalid URL literals
          }
        }
      }

      if (line.includes("_")) {
        ENV_PATTERN_RE.lastIndex = 0;
        for (const match of line.matchAll(ENV_PATTERN_RE)) {
          const envName = match[1]!;
          if (BASE_URL_ENV_RE.test(envName)) fileHasBaseUrlEnv.add(relFile);
          const service = inferServiceFromEnv(envName);
          if (service && service !== "app" && service !== "vite" && service !== "public" && service !== "node") {
            record({ kind: "env", service, value: envName, file: relFile, line: lineNo });
          }
        }
      }
    }
  }

  const services: AuditedExternalService[] = [];
  for (const service of [...byService.keys()].sort()) {
    const references = byService.get(service)!;
    const manifestEntry = resolvedManifest.entries.find((entry) => entryCoversService(entry, service, references));
    services.push({
      service,
      covered: manifestEntry !== undefined,
      ...(manifestEntry ? { manifestEntry } : {}),
      references,
    });
  }

  const covered = services.filter((s) => s.covered);
  const uncovered = services.filter((s) => !s.covered);
  const coveredServiceSet = new Set(covered.map((s) => s.service));

  const warnings: string[] = [];
  for (const [relFile, clients] of [...fileHttpClients.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (fileHasBaseUrlEnv.has(relFile)) continue;
    const referencedServices = fileServices.get(relFile);
    const hasCoveredService = referencedServices
      ? [...referencedServices].some((svc) => coveredServiceSet.has(svc))
      : false;
    if (hasCoveredService) continue;
    warnings.push(
      `${relFile}: imports generic HTTP client (${[...clients].sort().join(", ")}) without a *_BASE_URL env override or covered emulator manifest entry; ensure outbound calls route through emulators/manifest.json.`,
    );
  }

  return {
    ok: uncovered.length === 0,
    root: resolvedRoot,
    scannedFiles: files.length,
    manifest: resolvedManifest,
    services,
    covered,
    uncovered,
    httpClients,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 3. Interop adapter for `vercel-labs/emulate` (`emulate` / `@emulators/core`)
// ---------------------------------------------------------------------------

/** Minimal Fetch-compatible handler interface matching `@emulators/core` and Web Fetch emulators. */
export interface FetchEmulatorLike {
  readonly name?: string;
  fetch(request: Request): Response | Promise<Response>;
  reset?(): void | Promise<void>;
  snapshot?(): unknown | Promise<unknown>;
  restore?(snapshot: unknown): void | Promise<void>;
}

/** Function or object accepted by {@link wrapEmulateService}. */
export type EmulateServiceInput = ((request: Request) => Response | Promise<Response>) | FetchEmulatorLike;

/** Options for {@link wrapEmulateService}. */
export interface WrapEmulateServiceOptions {
  readonly service: string;
  readonly target: EmulateServiceInput;
  readonly options?: EmulatorOptions;
}

/** Running Vibestack-wrapped server over an external Fetch/`vercel-labs/emulate` handler. */
export interface WrappedEmulateService extends RunningEmulator<{ readonly service: string; readonly requests: number }> {
  readonly service: string;
}

function toFetchHandler(target: EmulateServiceInput): FetchEmulatorLike {
  if (typeof target === "function") {
    return { fetch: target };
  }
  return target;
}

async function writeFetchResponse(fetchRes: Response, outgoing: ServerResponse): Promise<void> {
  if (outgoing.writableEnded || outgoing.destroyed) return;
  const headers: Record<string, string | string[]> = { ...CORS_HEADERS };
  const setCookies = typeof fetchRes.headers.getSetCookie === "function" ? fetchRes.headers.getSetCookie() : [];
  fetchRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "transfer-encoding" || lower === "set-cookie") return;
    headers[lower] = value;
  });
  if (setCookies.length > 0) {
    headers["set-cookie"] = setCookies;
  }

  if (fetchRes.status === 204 || fetchRes.status === 304 || fetchRes.body === null) {
    outgoing.writeHead(fetchRes.status, headers);
    outgoing.end();
    return;
  }

  outgoing.writeHead(fetchRes.status, headers);
  outgoing.flushHeaders();
  const reader = fetchRes.body.getReader();
  const onClose = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  outgoing.once("close", onClose);
  try {
    while (!outgoing.writableEnded && !outgoing.destroyed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const canContinue = outgoing.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        if (!canContinue && !outgoing.writableEnded && !outgoing.destroyed) {
          await new Promise<void>((resolve) => {
            const doneWait = (): void => {
              outgoing.off("drain", doneWait);
              outgoing.off("close", doneWait);
              outgoing.off("error", doneWait);
              resolve();
            };
            outgoing.once("drain", doneWait);
            outgoing.once("close", doneWait);
            outgoing.once("error", doneWait);
          });
        }
      }
    }
  } finally {
    outgoing.off("close", onClose);
    if (!outgoing.writableEnded && !outgoing.destroyed) {
      outgoing.end();
    }
  }
}

function toWebRequest(parsed: ParsedRequest, origin: string): Request {
  const effectiveOrigin = parsed.headers.host ? `http://${parsed.headers.host}` : origin;
  const url = new URL(parsed.url.pathname + parsed.url.search, effectiveOrigin);
  const headers = new Headers();
  for (const [k, v] of Object.entries(parsed.headers)) {
    if (k === "host" || k === "content-length") continue;
    headers.set(k, v);
  }
  headers.set("x-vibestack-namespace", parsed.namespace);
  const hasBody = parsed.method !== "GET" && parsed.method !== "HEAD" && parsed.rawBytes.byteLength > 0;
  return new Request(url.toString(), {
    method: parsed.method,
    headers,
    ...(hasBody ? { body: new Uint8Array(parsed.rawBytes) } : {}),
  });
}

/**
 * Wrap a `vercel-labs/emulate` (`@emulators/core`) or standard Web Fetch emulator handler inside
 * Vibestack's loopback HTTP server, adding `/__control/*`, `FaultArmory`, `RequestLog`, and namespace headers.
 */
export async function wrapEmulateService(config: WrapEmulateServiceOptions): Promise<WrappedEmulateService> {
  const handler = toFetchHandler(config.target);
  const serviceName = config.service || handler.name || "emulate-service";
  let boundOrigin = `http://${config.options?.host ?? "127.0.0.1"}:${config.options?.port ?? 0}`;

  const running = await createEmulatorServer<{ readonly service: string; readonly requests: number }>({
    options: config.options,
    createInitial: () => ({ service: serviceName, requests: 0 }),
    onReset: async () => {
      if (handler.reset) await handler.reset();
    },
    onRequest: async (req, res, ctx) => {
      const current = ctx.getState();
      ctx.setState({ service: current.service, requests: current.requests + 1 });
      const webReq = toWebRequest(req, boundOrigin);
      const webRes = await handler.fetch(webReq);
      await writeFetchResponse(webRes, res);
    },
  });
  boundOrigin = running.origin;

  return {
    ...running,
    service: serviceName,
  };
}
