/**
 * Rate-limit policies for public callers and organization inference.
 *
 * Worker inference consumes exact per-organization windows from a Durable
 * Object using the locked primary policy. Non-Worker production surfaces keep
 * Redis compatibility, while local development uses an in-memory fallback.
 */

import { createHash } from "node:crypto";
import { ElizaError } from "@elizaos/core";
import { and, eq } from "drizzle-orm";
import type { DbTransaction } from "../../db/client";
import { apiKeys } from "../../db/schemas/api-keys";
import type { RouteParams } from "../api/hono-next-style-params";
import { cache } from "../cache/client";
import { getCloudAwareEnv } from "../runtime/cloud-bindings";
import {
  consumeAuthorizedInferenceRateLimit,
  consumeInferenceRateLimit,
  InferenceAdmissionGateUnavailableError,
} from "../services/inference-admission-gate";
import {
  fillInferenceAdmissionSnapshot,
  getInferenceAdmissionSnapshotCacheFirst,
  inferenceRateLimitConfig,
  warmInferenceAdmissionSnapshot,
} from "../services/inference-admission-snapshot";
import {
  type InferenceAdmissionSnapshot,
  isInferenceAdmissionSnapshot,
} from "../services/inference-auth-cache";
import {
  type InferenceBudgetPolicy,
  isRatePolicyAdmissionEnabled,
} from "../services/inference-funded-budget-admission";
import type { EndpointType, OrgRateLimitConfig } from "../services/org-rate-limits";
import { type OrgTierCacheExecutionContext, recalculateOrgTier } from "../services/org-rate-limits";
import { withOrganizationPolicyAdmission } from "../services/organization-policy-admission";
import {
  isOrganizationPolicyStamp,
  sameOrganizationPolicyStamp,
} from "../services/organization-policy-stamp";
import { requireOrganizationRateTier } from "../services/organization-quota-policy";
import { enforcePlanRequestLimit } from "../services/plan-request-limiter";
import { logger } from "../utils/logger";
import { getRequestCookie } from "../utils/request-cookie";
import { checkRateLimitRedis, type RateLimitResult } from "./rate-limit-redis";

function durableRateStateSelected(): boolean {
  const backend = getCloudAwareEnv().CLOUD_RATE_STATE_BACKEND;
  return Boolean(backend && backend !== "redis");
}

function sharedRateStateEnabled(): boolean {
  return durableRateStateSelected() || getCloudAwareEnv().REDIS_RATE_LIMITING === "true";
}

interface RateLimitConfig {
  windowMs: number; // Time window in milliseconds
  maxRequests: number; // Maximum requests per window
  keyGenerator?: (request: Request) => string; // Custom key generator
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

// In-memory store for rate limiting (FALLBACK ONLY)
// ⚠️  WARNING: This implementation uses in-memory storage and will NOT work correctly
// in multi-instance deployments. Each instance will have its own rate limit counter,
// allowing users to bypass limits by hitting different instances.
//
// ✅  FIXED: Redis-backed rate limiting is now available via REDIS_RATE_LIMITING=true
// This in-memory store is kept as a fallback for local development.
//
// PRODUCTION: Always set REDIS_RATE_LIMITING=true
const rateLimitStore = new Map<string, RateLimitEntry>();

/**
 * Background cleanup must not keep short-lived Node/Bun processes alive.
 * Cloudflare Workers return a numeric timer handle, while Node-compatible
 * runtimes return an object with `unref()`.
 */
function unrefNodeTimer(timer: ReturnType<typeof setInterval>): void {
  const candidate: unknown = timer;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    "unref" in candidate &&
    typeof candidate.unref === "function"
  ) {
    candidate.unref();
  }
}

// Validate rate limiting configuration on startup
let hasValidatedConfig = false;
function validateRateLimitConfig() {
  if (hasValidatedConfig) return;
  hasValidatedConfig = true;

  // Note: RATE_LIMIT_DISABLED=true skips this startup validation warning only;
  // actual rate limiting is still enforced. Use RATE_LIMIT_MULTIPLIER=1000 to
  // effectively bypass limits in development (replaces the old dev-mode behavior).
  if (process.env.RATE_LIMIT_DISABLED === "true" && process.env.NODE_ENV !== "production") {
    return;
  }

  if (process.env.NODE_ENV === "production") {
    if (!sharedRateStateEnabled()) {
      // ⚠️  IMPORTANT: On a single-server VPS, in-memory rate limiting is safe
      // because there is only one process. Multi-instance/serverless deployments
      // SHOULD configure Redis so limits are shared across instances.
      // We log a warning here instead of throwing so the first API call does not
      // fail with HTTP 500 (the original bug: hasValidatedConfig was set to true
      // BEFORE the throw, causing the first request to 500 and subsequent ones
      // to succeed — masking the misconfiguration while breaking UX).
      logger.warn(
        "[Rate Limit] ⚠️  In-memory rate limiting in production. " +
          "For multi-instance deployments set REDIS_RATE_LIMITING=true and configure Redis. " +
          "Single-server deployments are unaffected.",
      );
    } else {
      logger.info("[Rate Limit] ✓ Using Redis-backed rate limiting (production mode)");
    }
  } else {
    logger.info(
      "[Rate Limit] Development mode: same numeric limits as production; storage is in-memory (set REDIS_RATE_LIMITING=true to use Redis).",
    );
  }
}

/**
 * Clean up expired entries periodically
 */
const rateLimitCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    if (entry.resetAt < now) {
      rateLimitStore.delete(key);
    }
  }
}, 60000); // Clean every minute
unrefNodeTimer(rateLimitCleanupTimer);

/**
 * Mask sensitive keys for logging (never log full API keys)
 */
function maskKeyForLogging(key: string): string {
  if (key.startsWith("apikey:")) {
    const apiKey = key.slice(7);
    // Show prefix and last 4 chars only: apikey:eliza_****d458
    if (apiKey.length > 10) {
      return `apikey:${apiKey.slice(0, 6)}****${apiKey.slice(-4)}`;
    }
    return "apikey:****";
  }
  if (key.startsWith("anon:") && key.length > 12) {
    return `anon:${key.slice(5, 9)}****${key.slice(-4)}`;
  }
  return key;
}

/**
 * Generate rate limit key from request
 */
function getIpKey(request: Request): string {
  const ip =
    request.headers.get("x-real-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  return `ip:${ip}`;
}

function hashRateLimitIdentifier(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function getDefaultKey(request: Request): string {
  // Prefer stable, non-IP identifiers.
  //
  // - API key (server-to-server)
  // - authenticated user id (set by middleware on protected routes)
  // - anonymous session token (cookie or header)
  //
  // NOTE: We intentionally do NOT fall back to IP-based keys.
  const apiKey =
    request.headers.get("x-api-key") ||
    request.headers.get("X-API-Key") ||
    (() => {
      const auth = request.headers.get("authorization");
      if (!auth?.startsWith("Bearer ")) return null;
      const token = auth.slice(7);
      // Only treat "eliza_*" bearer tokens as API keys (matches proxy middleware behavior).
      return token.startsWith("eliza_") ? token : null;
    })();

  if (apiKey) return `apikey:${hashRateLimitIdentifier(apiKey)}`;

  const anonSession =
    request.headers.get("x-anonymous-session") ||
    request.headers.get("X-Anonymous-Session") ||
    getRequestCookie(request, "eliza-anon-session") ||
    null;
  if (anonSession) return `anon:${hashRateLimitIdentifier(anonSession)}`;

  // If we truly can't identify the caller, use a shared bucket (still not IP-based).
  return "public";
}

/**
 * Check rate limit for a request (synchronous, in-memory only)
 * Internal fallback for development mode.
 */
function checkRateLimit(
  request: Request,
  config: RateLimitConfig,
): {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfter?: number;
} {
  validateRateLimitConfig();

  const keyGenerator = config.keyGenerator || getDefaultKey;
  const key = keyGenerator(request);
  const now = Date.now();

  let entry = rateLimitStore.get(key);

  // Create new entry if doesn't exist or expired
  if (!entry || entry.resetAt < now) {
    entry = {
      count: 0,
      resetAt: now + config.windowMs,
    };
    rateLimitStore.set(key, entry);
  }

  // Increment count
  entry.count++;

  const allowed = entry.count <= config.maxRequests;
  const remaining = Math.max(0, config.maxRequests - entry.count);
  const retryAfter = allowed ? undefined : Math.ceil((entry.resetAt - now) / 1000);

  if (!allowed) {
    logger.warn("Rate limit exceeded", {
      key: maskKeyForLogging(key),
      count: entry.count,
      max: config.maxRequests,
      resetAt: new Date(entry.resetAt).toISOString(),
    });
  }

  return {
    allowed,
    remaining,
    resetAt: entry.resetAt,
    retryAfter,
  };
}

/**
 * Async rate limit check that uses Redis when REDIS_RATE_LIMITING=true
 * Falls back to in-memory for development. Use this for streaming endpoints.
 */
export async function checkRateLimitAsync(
  request: Request,
  config: RateLimitConfig,
): Promise<{
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfter?: number;
}> {
  const useRedis = sharedRateStateEnabled();
  const keyGenerator = config.keyGenerator || getDefaultKey;
  const key = keyGenerator(request);

  if (useRedis) {
    const result = await checkRateLimitRedis(key, config.windowMs, config.maxRequests);
    logger.debug(
      `[Rate Limit] Redis check for key=${maskKeyForLogging(key)}, allowed=${result.allowed}, remaining=${result.remaining}`,
    );
    return result;
  }

  const result = checkRateLimit(request, config);
  logger.debug(
    `[Rate Limit] In-memory check for key=${maskKeyForLogging(key)}, allowed=${result.allowed}, remaining=${result.remaining}`,
  );
  return result;
}

/**
 * 100 requests / 60s per org — shared numeric policy for MCP integration routes, core MCP, and A2A org limits.
 * Keys are still namespaced per surface (`mcp:ratelimit:…`, `a2a:…`) so limits do not collide.
 */
export const ORGANIZATION_SERVICE_BURST_LIMIT = {
  windowMs: 60_000,
  maxRequests: 100,
} as const;

type RateLimitPolicy = "redis" | "in-memory" | "durable-object";

export function rateLimitExceededPayload(
  result: RateLimitResult,
  maxRequests: number,
  windowMs: number,
  policy: RateLimitPolicy,
): {
  body: {
    success: false;
    error: string;
    code: "rate_limit_exceeded";
    message: string;
    retryAfter?: number;
    retryAfterSeconds: number;
  };
  headers: Record<string, string>;
} {
  const body = {
    success: false as const,
    error: "Too many requests",
    code: "rate_limit_exceeded" as const,
    message: `Rate limit exceeded. Maximum ${maxRequests} requests per ${Math.ceil(windowMs / 1000)} seconds.`,
    retryAfter: result.retryAfter,
    // Native clients read retry timing from the body only (no headers).
    retryAfterSeconds: result.retryAfter ?? 60,
  };
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": maxRequests.toString(),
    "X-RateLimit-Remaining": result.remaining.toString(),
    "X-RateLimit-Reset": new Date(result.resetAt).toISOString(),
    "X-RateLimit-Policy": policy,
    "Retry-After": result.retryAfter?.toString() || "60",
  };
  return { body, headers };
}

/** Native `Response` for handlers that avoid duplicated JSON serialization helpers. */
export function rateLimitExceededResponse(
  result: RateLimitResult,
  maxRequests: number,
  windowMs: number,
  policy: RateLimitPolicy,
): Response {
  const { body, headers } = rateLimitExceededPayload(result, maxRequests, windowMs, policy);
  const h = new Headers(headers);
  h.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status: 429, headers: h });
}

export function mcpOrgRateLimitRedisKey(organizationId: string, integrationSlug?: string): string {
  return integrationSlug
    ? `mcp:ratelimit:${integrationSlug}:${organizationId}`
    : `mcp:ratelimit:${organizationId}`;
}

/**
 * Redis org burst limit for MCP surfaces. Returns a 429 `Response` when denied, or `null` when allowed.
 */
export async function enforceMcpOrganizationRateLimit(
  organizationId: string,
  integrationSlug?: string,
): Promise<Response | null> {
  const { windowMs, maxRequests } = ORGANIZATION_SERVICE_BURST_LIMIT;
  const key = mcpOrgRateLimitRedisKey(organizationId, integrationSlug);
  const result = await checkRateLimitRedis(key, windowMs, maxRequests);
  if (result.allowed) return null;
  return rateLimitExceededResponse(
    result,
    maxRequests,
    windowMs,
    durableRateStateSelected() ? "durable-object" : "redis",
  );
}

/**
 * #9899 Tier-3: in-isolate decision lease for the non-Worker Redis
 * compatibility path. Cache-only
 * Worker inference returns through the Durable Object branch above and never
 * reaches this structure. The lease serves repeat Node-process decisions for
 * the same (org, endpoint) from memory, bounded by a local budget, and falls
 * back to Redis when the budget is spent or the lease expires.
 *
 * CONVERGENT, not lossy: every leased request is counted. `localUsed` is
 * carried into the NEXT authoritative check (`checkRateLimitRedis`'s
 * `carriedCount` appends them to the sliding window before counting), and the
 * carry survives lease expiry — entries are only replaced when their count has
 * been handed to Redis. So a hot isolate can exceed the org limit by at most
 * ONE in-flight lease budget (min(remaining, the org's pro-rated window share
 * per TTL)) before the window catches up and denies; sustained throughput
 * converges to the org limit. Residual: a carry is lost if the isolate dies
 * (bounded ≤ one budget) or if Redis fails open on the flush (limits are
 * fail-open then anyway). Denials are leased too, which stops a limited org
 * from re-hammering Redis until the lease expires.
 */
const ORG_RATE_LIMIT_LEASE_TTL_MS = 5_000;
const ORG_RATE_LIMIT_LEASE_MAX_KEYS = 4096;

interface OrgRateLimitLease {
  config: OrgRateLimitConfig;
  result: RateLimitResult;
  /**
   * Requests this isolate served off the lease since the last Redis check.
   * NOT dropped at expiry — flushed to Redis as `carriedCount` on the next
   * authoritative check so the window converges to the true count.
   */
  localUsed: number;
  /** Local allowance: min(remaining, pro-rated share of the window per TTL). */
  localBudget: number;
  expiresAt: number;
  /**
   * Single-flight owner for flushing `localUsed` into Redis. A request claims
   * this synchronously before any await; concurrent authoritative checks may
   * still ask Redis for their own request, but cannot double-carry the same
   * local usage or publish a stale replacement lease.
   */
  flushToken?: symbol;
}

// A plain Map (not the TTL LRU): expiry must NOT delete an entry, because its
// localUsed is the pending carry that keeps the Redis window honest.
const orgRateLimitLeases = new Map<string, OrgRateLimitLease>();

function evictSettledLeases(now: number): void {
  if (orgRateLimitLeases.size < ORG_RATE_LIMIT_LEASE_MAX_KEYS) return;
  for (const [key, lease] of orgRateLimitLeases) {
    // Only entries with nothing left to flush are safe to drop.
    if (lease.expiresAt <= now && lease.localUsed === 0) {
      orgRateLimitLeases.delete(key);
    }
  }
}

/** Test hook: reset the org rate-limit decision leases between tests. */
export function __clearOrgRateLimitLeases(): void {
  orgRateLimitLeases.clear();
}

/**
 * The organization rate policy could not be proven for this request: the
 * primary fill disagreed with itself, a carried API-key decision lacked its
 * key cap, or a concurrent policy change superseded the observation. It is a
 * retryable 503; a cold cache never raises it.
 */
export class OrgRateLimitCacheNotReadyError extends Error {
  readonly cacheRead: "invalid" | "stale";

  constructor(cacheRead: "invalid" | "stale") {
    super("Organization rate-limit policy is unavailable");
    this.name = "OrgRateLimitCacheNotReadyError";
    this.cacheRead = cacheRead;
  }
}

function rateLimitUnavailableResponse(): Response {
  return Response.json(
    {
      success: false,
      error: "Rate limit unavailable",
      code: "rate_limit_unavailable",
      message: "The inference rate limiter is temporarily unavailable.",
    },
    {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": "1",
        "X-RateLimit-Policy": "durable-object",
      },
    },
  );
}

const API_KEY_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Reads the presenting key's own cap (`api_keys.rate_limit`, requests per
 * minute across every endpoint) inside the policy transaction. The cap only
 * narrows the plan tier: it is returned only when it can bind, i.e. when it is
 * below the plan's combined per-minute tier across all endpoints.
 */
export async function readApiKeyRateLimit(
  tx: DbTransaction,
  organizationId: string,
  apiKeyId: string,
  tier: ReturnType<typeof requireOrganizationRateTier>,
): Promise<{ id: string; maxRequests: number } | null | "missing"> {
  const [row] = await tx
    .select({ rateLimit: apiKeys.rate_limit })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, apiKeyId), eq(apiKeys.organization_id, organizationId)));
  if (!row) return "missing";
  const planCeiling = tier.completionsRpm + tier.embeddingsRpm + tier.standardRpm + tier.strictRpm;
  if (!Number.isSafeInteger(row.rateLimit) || row.rateLimit <= 0) return "missing";
  return row.rateLimit < planCeiling ? { id: apiKeyId, maxRequests: row.rateLimit } : null;
}

/**
 * The presenting key's cap from the cached auth decision, narrowed exactly as
 * {@link readApiKeyRateLimit} narrows the primary row: returned only when it
 * binds below the plan's combined per-minute tier. `undefined` means the cache
 * cannot prove the cap (treated as a cache miss, never as "no cap").
 */
export function cachedApiKeyRateCap(
  apiKeyId: string,
  apiKeyRateLimit: number | undefined,
  rateLimits: InferenceAdmissionSnapshot["rateLimits"],
): { id: string; maxRequests: number } | null | undefined {
  if (!Number.isSafeInteger(apiKeyRateLimit) || (apiKeyRateLimit ?? 0) <= 0) return undefined;
  const planCeiling =
    rateLimits.completionsRpm +
    rateLimits.embeddingsRpm +
    rateLimits.standardRpm +
    rateLimits.strictRpm;
  return (apiKeyRateLimit as number) < planCeiling
    ? { id: apiKeyId, maxRequests: apiKeyRateLimit as number }
    : null;
}

/**
 * Consume the organization budget object's compatibility rate window for a
 * funded-budget organization. The signature grants only a rate decision.
 */
async function consumeBudgetRateWindow(
  organizationId: string,
  endpointType: EndpointType,
  budgetPolicy: InferenceBudgetPolicy,
  apiKeyCap: { id: string; maxRequests: number } | null,
): Promise<Response | null> {
  const { inferenceBudgetGateRequest } = await import(
    "../services/inference-funded-budget-admission"
  );
  const { signBudgetEffect } = await import("../services/inference-funding-budget-protocol");
  const signingSecret = getCloudAwareEnv().INFERENCE_FUNDING_BUDGET_SEAL_SECRET;
  if (!signingSecret) return rateLimitUnavailableResponse();
  const requestId = crypto.randomUUID();
  const windowStartedAt = Math.floor(Date.now() / 60_000) * 60_000;
  const keyId = apiKeyCap?.id ?? null;
  const keyLimit = apiKeyCap?.maxRequests ?? null;
  const signature = await signBudgetEffect(
    JSON.stringify([
      "inference-budget-primary-rate-v1",
      organizationId,
      requestId,
      budgetPolicy.epoch,
      budgetPolicy.policyGeneration,
      endpointType,
      keyId,
      keyLimit,
      windowStartedAt,
    ]),
    signingSecret,
  );
  try {
    await inferenceBudgetGateRequest(organizationId, "/budget/authoritative-rate", {
      requestId,
      policyEpoch: budgetPolicy.epoch,
      policyGeneration: budgetPolicy.policyGeneration,
      endpointType,
      keyId,
      keyLimit,
      windowStartedAt,
      signature,
    });
    return null;
  } catch (error) {
    const { RateLimitError } = await import("../api/errors");
    if (error instanceof RateLimitError)
      return Response.json(
        { error: "Rate limit exceeded" },
        { status: 429, headers: { "Retry-After": "60" } },
      );
    throw error;
  }
}

/** One exact Durable Object window decision from an already-resolved policy. */
const ISOLATE_RATE_WINDOW_MS = 60_000;
const ISOLATE_RATE_MAX_KEYS = 4_096;
const isolateRateWindows = new Map<string, { count: number; resetAt: number }>();

function isolateRateWindow(key: string, now: number): { count: number; resetAt: number } {
  const current = isolateRateWindows.get(key);
  if (current && current.resetAt > now) return current;
  if (!current && isolateRateWindows.size >= ISOLATE_RATE_MAX_KEYS) {
    for (const [staleKey, window] of isolateRateWindows) {
      if (window.resetAt <= now) isolateRateWindows.delete(staleKey);
    }
    if (isolateRateWindows.size >= ISOLATE_RATE_MAX_KEYS) {
      const oldest = isolateRateWindows.keys().next().value;
      if (oldest !== undefined) isolateRateWindows.delete(oldest);
    }
  }
  const window = { count: 0, resetAt: now + ISOLATE_RATE_WINDOW_MS };
  isolateRateWindows.set(key, window);
  return window;
}

/** Test hook: reset the in-isolate request windows between tests. */
export function __clearIsolateRateWindows(): void {
  isolateRateWindows.clear();
}

/** Count one request against the organization tier and the key cap, in memory. */
export function consumeIsolateRateWindow(
  organizationId: string,
  endpointType: EndpointType,
  maxRequests: number,
  apiKeyCap: { id: string; maxRequests: number } | null,
): Response | null {
  const now = Date.now();
  const orgWindow = isolateRateWindow(`org:${organizationId}:${endpointType}`, now);
  const keyWindow = apiKeyCap ? isolateRateWindow(`apikey:${apiKeyCap.id}`, now) : null;
  const denied =
    orgWindow.count >= maxRequests
      ? { window: orgWindow, limit: maxRequests }
      : keyWindow && apiKeyCap && keyWindow.count >= apiKeyCap.maxRequests
        ? { window: keyWindow, limit: apiKeyCap.maxRequests }
        : null;
  if (denied) {
    return rateLimitExceededResponse(
      {
        allowed: false,
        remaining: 0,
        resetAt: denied.window.resetAt,
        retryAfter: Math.max(1, Math.ceil((denied.window.resetAt - now) / 1_000)),
      },
      denied.limit,
      ISOLATE_RATE_WINDOW_MS,
      "in-memory",
    );
  }
  orgWindow.count += 1;
  if (keyWindow) keyWindow.count += 1;
  return null;
}

async function consumeDurableRateWindow(
  organizationId: string,
  endpointType: EndpointType,
  maxRequests: number,
  apiKeyCap: { id: string; maxRequests: number } | null,
): Promise<Response | null> {
  const windowMs = 60_000;
  try {
    const result = await consumeInferenceRateLimit({
      organizationId,
      endpointType,
      windowMs,
      maxRequests,
      ...(apiKeyCap && { apiKey: apiKeyCap }),
    });
    if (result.allowed) return null;
    return rateLimitExceededResponse(
      result,
      apiKeyCap ? Math.min(maxRequests, apiKeyCap.maxRequests) : maxRequests,
      windowMs,
      "durable-object",
    );
  } catch (error) {
    // error-policy:J4 inference requests fail closed with a distinct
    // retryable response when the authoritative Worker limiter is down.
    if (error instanceof InferenceAdmissionGateUnavailableError) {
      logger.warn("[RateLimit] Inference admission gate unavailable", {
        organizationId,
        endpointType,
        error: error.message,
      });
      return rateLimitUnavailableResponse();
    }
    throw error;
  }
}

/**
 * Worker hot path: decide from the cached admission snapshot (tier RPM, key
 * cap, funded-budget epoch) and the organization Durable Object only. A warm
 * request never reads Postgres. A missing snapshot, or a carried policy the
 * snapshot cannot prove, is filled from the primary once, inline, so a cold
 * or superseded cache never fails the request.
 */
async function admitFromCachedPolicy(
  organizationId: string,
  endpointType: EndpointType,
  options: {
    config?: OrgRateLimitConfig;
    admissionSnapshot?: InferenceAdmissionSnapshot;
    apiKeyId?: string | null;
    apiKeyRateLimit?: number;
  },
): Promise<Response | null> {
  let snapshot = isInferenceAdmissionSnapshot(options.admissionSnapshot)
    ? options.admissionSnapshot
    : await getInferenceAdmissionSnapshotCacheFirst(organizationId);
  let config = options.config ?? inferenceRateLimitConfig(snapshot, endpointType);
  if (!cachedRateConfigMatches(config, snapshot, endpointType)) {
    snapshot = await fillInferenceAdmissionSnapshot(organizationId);
    config = inferenceRateLimitConfig(snapshot, endpointType);
    if (!cachedRateConfigMatches(config, snapshot, endpointType))
      throw new OrgRateLimitCacheNotReadyError("invalid");
  }
  let apiKeyCap: { id: string; maxRequests: number } | null = null;
  if (options.apiKeyId) {
    // Every authorized API-key decision carries the key's rate limit.
    const cap = cachedApiKeyRateCap(options.apiKeyId, options.apiKeyRateLimit, snapshot.rateLimits);
    if (cap === undefined) throw new OrgRateLimitCacheNotReadyError("invalid");
    apiKeyCap = cap;
  }
  const { isFundedBudgetAdmissionEnabled } = await import(
    "../services/inference-funded-budget-admission"
  );
  if (
    isFundedBudgetAdmissionEnabled() &&
    snapshot.fundedBudget &&
    snapshot.fundedBudget.organizationId === organizationId
  )
    return await consumeBudgetRateWindow(
      organizationId,
      endpointType,
      snapshot.fundedBudget,
      apiKeyCap,
    );
  return await consumeDurableRateWindow(
    organizationId,
    endpointType,
    (config as OrgRateLimitConfig).maxRequests,
    apiKeyCap,
  );
}

function cachedRateConfigMatches(
  config: OrgRateLimitConfig | undefined,
  snapshot: InferenceAdmissionSnapshot,
  endpointType: EndpointType,
): config is OrgRateLimitConfig {
  return (
    config !== undefined &&
    isOrganizationPolicyStamp(config.authority) &&
    sameOrganizationPolicyStamp(config.authority, snapshot.authority) &&
    config.maxRequests === snapshot.rateLimits[`${endpointType}Rpm`]
  );
}

/** Rate-policy proof: an organization epoch and the key cap read with it. */
export interface InferenceRatePolicyProof {
  policy: InferenceBudgetPolicy;
  credential: {
    kind: "api_key";
    credentialId: string;
    userId: string;
    rateLimit: number;
    expiresAt: number | null;
  };
}

/**
 * Build the proof from one authorized API-key auth context. The context's
 * admission snapshot and key fields were read in one primary snapshot (and
 * the cache write drops the proof if a mutation intervened), so the epoch
 * vouches for exactly this key cap. Returns undefined when anything is absent.
 */
export function inferenceRatePolicyProof(ctx: {
  orgId: string;
  userId: string;
  apiKeyId?: string | null;
  apiKeyRateLimit?: number;
  apiKeyExpiresAt?: number | null;
  admission?: { ratePolicy?: InferenceBudgetPolicy };
}): InferenceRatePolicyProof | undefined {
  const policy = ctx.admission?.ratePolicy;
  if (
    !policy?.rateEnabled ||
    policy.organizationId !== ctx.orgId ||
    !ctx.apiKeyId ||
    !Number.isSafeInteger(ctx.apiKeyRateLimit) ||
    (ctx.apiKeyRateLimit ?? 0) <= 0 ||
    ctx.apiKeyExpiresAt === undefined
  )
    return undefined;
  return {
    policy,
    credential: {
      kind: "api_key",
      credentialId: ctx.apiKeyId,
      userId: ctx.userId,
      rateLimit: ctx.apiKeyRateLimit as number,
      expiresAt: ctx.apiKeyExpiresAt,
    },
  };
}

const RATE_POLICY_FALLBACK = Symbol("rate-policy-fallback");

/**
 * Decide a request from the cached rate-policy proof with Durable Object
 * calls only. Returns the fallback marker whenever the proof cannot be
 * accepted as-is; the caller then decides from the cached policy (Worker) or
 * the primary path (other hosts). Only an
 * allow or a counter denial is returned as a decision.
 */
async function admitByRatePolicy(
  organizationId: string,
  endpointType: EndpointType,
  proof: InferenceRatePolicyProof,
  options: {
    executionCtx?: OrgTierCacheExecutionContext;
    config?: OrgRateLimitConfig;
    apiKeyId?: string | null;
    userId?: string | null;
  },
): Promise<Response | null | typeof RATE_POLICY_FALLBACK> {
  const { policy, credential } = proof;
  if (
    !options.executionCtx ||
    !isRatePolicyAdmissionEnabled() ||
    policy.organizationId !== organizationId ||
    policy.rateEnabled !== true ||
    policy.validUntil <= Date.now() ||
    credential.kind !== "api_key" ||
    !options.apiKeyId ||
    credential.credentialId !== options.apiKeyId ||
    (options.userId != null && credential.userId !== options.userId) ||
    // A supplied observation must agree with the proof it travels with.
    (options.config !== undefined &&
      (options.config.authority?.generation !== policy.policyGeneration ||
        options.config.maxRequests !== policy.rateLimits[`${endpointType}Rpm`]))
  )
    return RATE_POLICY_FALLBACK;
  try {
    const decision = await consumeAuthorizedInferenceRateLimit({
      organizationId,
      endpointType,
      policyEpoch: policy.epoch,
      policyGeneration: policy.policyGeneration,
      credential,
    });
    if (decision.allowed) return null;
    const tiers = policy.rateLimits;
    const planCeiling =
      tiers.completionsRpm + tiers.embeddingsRpm + tiers.standardRpm + tiers.strictRpm;
    const maxRequests = tiers[`${endpointType}Rpm`];
    return rateLimitExceededResponse(
      decision,
      credential.rateLimit < planCeiling
        ? Math.min(maxRequests, credential.rateLimit)
        : maxRequests,
      60_000,
      "durable-object",
    );
  } catch (error) {
    if (!(error instanceof InferenceAdmissionGateUnavailableError)) throw error;
    // error-policy:J4 a refused or unavailable proof is not a decision; the
    // primary path re-reads policy and key cap under the policy lock.
    logger.info("[RateLimit] Rate-policy admission fell back to the primary path", {
      organizationId,
      endpointType,
      reason: error.message,
    });
    return RATE_POLICY_FALLBACK;
  }
}

/**
 * Per-org tier-based rate limit. Returns a 429 `Response` when denied, or `null` when allowed.
 * Call INSIDE the handler AFTER auth — same pattern as enforceMcpOrganizationRateLimit.
 *
 * With `apiKeyId`, the key's own `rate_limit` (requests per minute across all
 * endpoints) is enforced as a cap under the plan tier in the same decision.
 *
 * Completions first pass the configured plan burst and sustained buckets
 * (`plan-request-limiter`). That check is in memory and runs before the
 * policy transaction, so a refused request does no database or Durable Object
 * work and an admitted one gains no round trip.
 */
export async function enforceOrgRateLimit(
  organizationId: string,
  endpointType: EndpointType,
  options: {
    cacheOnly?: boolean;
    executionCtx?: OrgTierCacheExecutionContext;
    /** Config carried by the combined inference decision; avoids a tier KV read. */
    config?: OrgRateLimitConfig;
    /** Presenting API key; its `rate_limit` caps requests under the plan tier. */
    apiKeyId?: string | null;
    /**
     * Cached `api_keys.rate_limit` from the combined auth decision. Required
     * with `apiKeyId` on the `cacheOnly` path, which never reads the key row.
     */
    apiKeyRateLimit?: number;
    /** Combined auth-cache admission snapshot (tier, key-cap ceiling, budget epoch). */
    admissionSnapshot?: InferenceAdmissionSnapshot;
    /** Authenticated user; with the organization and plan it keys the plan buckets. */
    userId?: string | null;
    /**
     * Cached rate-policy proof from the authorized API-key context (see
     * `inferenceRatePolicyProof`). With `INFERENCE_RATE_POLICY_ADMISSION` the
     * organization Durable Object decides it without a primary transaction;
     * any refusal other than a rate denial falls back to the primary path.
     */
    ratePolicy?: InferenceRatePolicyProof;
    fundedBudget?: {
      policy: import("../services/inference-funded-budget-admission").InferenceBudgetPolicy;
      credential: import("../services/inference-credential-revocation").InferenceCredentialCheck;
      requestId: string;
      onReceipt(receipt: string): void;
    };
  } = {},
): Promise<Response | null> {
  if (endpointType === "completions") {
    const planLimited = enforcePlanRequestLimit({
      organizationId,
      userId: options.userId,
      planKey: options.config?.planKey,
      planEffectiveUntil: options.config?.authority?.effectiveUntil,
    });
    if (planLimited) return planLimited;
  }
  try {
    if (options.ratePolicy && options.cacheOnly && !options.fundedBudget) {
      const decided = await admitByRatePolicy(
        organizationId,
        endpointType,
        options.ratePolicy,
        options,
      );
      if (decided !== RATE_POLICY_FALLBACK) return decided;
    }
    if (options.fundedBudget) {
      const { inferenceBudgetGateRequest, isFundedBudgetAdmissionEnabled } = await import(
        "../services/inference-funded-budget-admission"
      );
      const proof = options.fundedBudget;
      if (!isFundedBudgetAdmissionEnabled() || proof.policy.organizationId !== organizationId)
        return rateLimitUnavailableResponse();
      try {
        const result = await inferenceBudgetGateRequest<{ rateReceipt?: string }>(
          organizationId,
          "/budget/rate",
          {
            requestId: proof.requestId,
            policyEpoch: proof.policy.epoch,
            policyGeneration: proof.policy.policyGeneration,
            credential: proof.credential,
            endpointType,
            windowMs: 60_000,
          },
        );
        if (typeof result.rateReceipt !== "string") return rateLimitUnavailableResponse();
        proof.onReceipt(result.rateReceipt);
        return null;
      } catch (error) {
        const { RateLimitError } = await import("../api/errors");
        if (error instanceof RateLimitError)
          return Response.json(
            { error: "Rate limit exceeded" },
            { status: 429, headers: { "Retry-After": "60" } },
          );
        throw error;
      }
    }
    // The Worker hot path never reads Postgres: the cached policy and the
    // organization Durable Object decide, including after a refused
    // rate-policy proof.
    // Hosts without any configured cache backend (local dev, e2e) keep the
    // authoritative path; a cache miss there could never hydrate.
    if (options.cacheOnly && cache.isBackendConfigured())
      return await admitFromCachedPolicy(organizationId, endpointType, options);
    return await withOrganizationPolicyAdmission(
      organizationId,
      options.config?.authority,
      async (policy, tx) => {
        const authoritativeConfig: OrgRateLimitConfig = {
          windowMs: 60_000,
          maxRequests: requireOrganizationRateTier(policy)[`${endpointType}Rpm`],
          authority: policy.authority,
        };
        const apiKeyCap = options.apiKeyId
          ? await readApiKeyRateLimit(
              tx,
              organizationId,
              options.apiKeyId,
              requireOrganizationRateTier(policy),
            )
          : null;
        // The key authenticated this request but is gone from the primary
        // (revoked or deleted mid-flight): refuse rather than drop its cap.
        if (apiKeyCap === "missing") return rateLimitUnavailableResponse();
        const { readInferenceBudgetPolicy } = await import(
          "../services/inference-funded-budget-admission"
        );
        const budgetPolicy = await readInferenceBudgetPolicy(tx, organizationId, policy);
        // Compatibility callers use the same counters as delegated callers.
        // Their current primary read supplies the key cap.
        if (budgetPolicy)
          return await consumeBudgetRateWindow(
            organizationId,
            endpointType,
            budgetPolicy,
            apiKeyCap ?? null,
          );
        // Mirror withRateLimit: skip when no shared backend is selected (development).
        if (!sharedRateStateEnabled()) return null;

        if (apiKeyCap) {
          const keyResult = await checkRateLimitRedis(
            `apikey:${apiKeyCap.id}:rpm`,
            API_KEY_RATE_LIMIT_WINDOW_MS,
            apiKeyCap.maxRequests,
          );
          if (!keyResult.allowed)
            return rateLimitExceededResponse(
              keyResult,
              apiKeyCap.maxRequests,
              API_KEY_RATE_LIMIT_WINDOW_MS,
              durableRateStateSelected() ? "durable-object" : "redis",
            );
        }

        const leaseEnabled = !durableRateStateSelected();
        const leaseKey = `${organizationId}:${endpointType}`;
        const now = Date.now();
        // Read the lease even when the flag is off: a flag flip must still flush any
        // pending carry into the window instead of orphaning it.
        const lease = orgRateLimitLeases.get(leaseKey);
        const flushToken = Symbol(leaseKey);
        let ownsLeaseFlush = false;
        let carriedCount = 0;

        if (
          leaseEnabled &&
          lease &&
          lease.expiresAt > now &&
          isOrganizationPolicyStamp(lease.config.authority) &&
          sameOrganizationPolicyStamp(lease.config.authority, policy.authority) &&
          lease.config.maxRequests === authoritativeConfig.maxRequests
        ) {
          if (!lease.result.allowed) {
            return rateLimitExceededResponse(
              lease.result,
              lease.config.maxRequests,
              lease.config.windowMs,
              "redis",
            );
          }
          if (!lease.flushToken && lease.localUsed < lease.localBudget) {
            lease.localUsed++;
            return null;
          }
          // Local budget spent — fall through to the authoritative check, which
          // flushes localUsed into the window before deciding.
        }

        if (lease && !lease.flushToken) {
          carriedCount = lease.localUsed;
          lease.localUsed = 0;
          lease.flushToken = flushToken;
          ownsLeaseFlush = true;
        }

        const config = authoritativeConfig;
        const { windowMs, maxRequests } = config;
        const key = `org:${organizationId}:${endpointType}`;
        const result = await checkRateLimitRedis(key, windowMs, maxRequests, { carriedCount });
        if (leaseEnabled) {
          evictSettledLeases(now);
          const currentLease = orgRateLimitLeases.get(leaseKey);
          if (
            !lease ||
            (ownsLeaseFlush && currentLease === lease && lease.flushToken === flushToken)
          ) {
            orgRateLimitLeases.set(leaseKey, {
              config,
              result,
              localUsed: lease && currentLease === lease ? lease.localUsed : 0,
              localBudget: Math.min(
                result.remaining,
                Math.ceil((maxRequests * ORG_RATE_LIMIT_LEASE_TTL_MS) / windowMs),
              ),
              expiresAt: now + ORG_RATE_LIMIT_LEASE_TTL_MS,
            });
          }
        } else if (lease && ownsLeaseFlush) {
          // Flag flipped off: the carry above was just flushed — drop the entry.
          orgRateLimitLeases.delete(leaseKey);
        }
        if (result.allowed) return null;
        return rateLimitExceededResponse(
          result,
          maxRequests,
          windowMs,
          durableRateStateSelected() ? "durable-object" : "redis",
        );
      },
    );
  } catch (error) {
    // error-policy:J4 a superseded policy observation triggers keyed
    // regeneration and a retryable unavailable response.
    if (error instanceof OrgRateLimitCacheNotReadyError) throw error;
    if (
      !(error instanceof ElizaError) ||
      !["ORGANIZATION_POLICY_STALE", "ORGANIZATION_POLICY_UNAVAILABLE"].includes(error.code)
    )
      throw error;
    if (options.executionCtx)
      options.executionCtx.waitUntil(
        Promise.all([
          recalculateOrgTier(organizationId),
          warmInferenceAdmissionSnapshot(organizationId),
        ]).catch((cause) => {
          // error-policy:J7 background policy regeneration is observed here; admission remains explicitly unavailable until it succeeds.
          logger.warn("[RateLimit] Current policy regeneration failed", {
            organizationId,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }),
      );
    throw new OrgRateLimitCacheNotReadyError("stale");
  }
}

/**
 * Rate limit middleware wrapper for API routes
 * Compatible with Next.js 15 where params is a Promise
 * Supports both Response and Response return types
 *
 * Uses Redis-backed rate limiting when REDIS_RATE_LIMITING=true (production)
 * Falls back to in-memory rate limiting for local development
 */
type StaticRouteHandler = (request: Request) => Promise<Response>;
type DynamicRouteHandler<T extends Record<string, string | string[]>> = (
  request: Request,
  context: RouteParams<T>,
) => Promise<Response>;

export function withRateLimit(
  handler: StaticRouteHandler,
  config: RateLimitConfig,
): StaticRouteHandler;
export function withRateLimit<T extends Record<string, string | string[]> = Record<string, string>>(
  handler: DynamicRouteHandler<T>,
  config: RateLimitConfig,
): DynamicRouteHandler<T>;
export function withRateLimit<T extends Record<string, string | string[]> = Record<string, string>>(
  handler: StaticRouteHandler | DynamicRouteHandler<T>,
  config: RateLimitConfig,
) {
  return async (request: Request, context?: RouteParams<T>): Promise<Response> => {
    const useRedis = sharedRateStateEnabled();
    const keyGenerator = config.keyGenerator || getDefaultKey;
    const key = keyGenerator(request);

    let result;
    if (useRedis) {
      result = await checkRateLimitRedis(key, config.windowMs, config.maxRequests);
      logger.debug(
        `[Rate Limit] Redis check for key=${maskKeyForLogging(key)}, allowed=${result.allowed}, remaining=${result.remaining}`,
      );
    } else {
      result = checkRateLimit(request, config);
      logger.debug(
        `[Rate Limit] In-memory check for key=${maskKeyForLogging(key)}, allowed=${result.allowed}, remaining=${result.remaining}`,
      );
    }

    // Add rate limit headers
    const headers = {
      "X-RateLimit-Limit": config.maxRequests.toString(),
      "X-RateLimit-Remaining": result.remaining.toString(),
      "X-RateLimit-Reset": new Date(result.resetAt).toISOString(),
      "X-RateLimit-Policy": durableRateStateSelected()
        ? "durable-object"
        : useRedis
          ? "redis"
          : "in-memory",
    };

    if (!result.allowed) {
      logger.warn(
        `[Rate Limit] Request blocked for key=${maskKeyForLogging(key)}, limit=${config.maxRequests}, window=${config.windowMs}ms`,
      );

      const policy: RateLimitPolicy = durableRateStateSelected()
        ? "durable-object"
        : useRedis
          ? "redis"
          : "in-memory";
      return rateLimitExceededResponse(result, config.maxRequests, config.windowMs, policy);
    }

    // Call the actual handler
    const response =
      context === undefined
        ? await (handler as StaticRouteHandler)(request)
        : await (handler as DynamicRouteHandler<T>)(request, context);

    // Add rate limit headers to successful responses
    // Create new response with additional headers to preserve immutability
    const newHeaders = new Headers(response.headers);
    for (const [headerKey, value] of Object.entries(headers)) {
      newHeaders.set(headerKey, value);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  };
}

/**
 * Get rate limit multiplier from environment.
 * Allows local developers to increase limits without code changes.
 * Set RATE_LIMIT_MULTIPLIER=100 in .env.local to effectively disable limits during dev.
 * Default is 1 (production-level limits).
 *
 * NOTE: Multiplier is ignored in production (NODE_ENV=production) to prevent
 * accidental rate limit inflation from leftover staging/dev configuration.
 */
function getRateLimitMultiplier(): number {
  // In production, always enforce strict rate limits (multiplier = 1)
  if (process.env.NODE_ENV === "production") {
    return 1;
  }
  const multiplier = process.env.RATE_LIMIT_MULTIPLIER;
  if (!multiplier) return 1;
  // Use parseInt to match env-validator which only accepts integer strings (/^\d+$/)
  const parsed = Number.parseInt(multiplier, 10);
  return Number.isNaN(parsed) || parsed < 1 ? 1 : parsed;
}

/**
 * Preset rate limit configurations (same values in dev and production).
 * Only the backing store differs: Redis when REDIS_RATE_LIMITING=true, else in-memory.
 *
 * NOTE FOR LOCAL DEVELOPMENT: These are production-level limits by default.
 * Set RATE_LIMIT_MULTIPLIER=100 in .env.local to increase limits for local dev/testing.
 */
const rateLimitMultiplier = getRateLimitMultiplier();

export const RateLimitPresets = {
  /** 60 requests per minute - standard API endpoints */
  STANDARD: {
    windowMs: 60000,
    maxRequests: 60 * rateLimitMultiplier,
  },

  /** 10 requests per minute - sensitive operations */
  STRICT: {
    windowMs: 60000,
    maxRequests: 10 * rateLimitMultiplier,
  },

  /** 200 requests per minute - high-throughput endpoints */
  RELAXED: {
    windowMs: 60000,
    maxRequests: 200 * rateLimitMultiplier,
  },

  /** 5 requests per 5 minutes - critical/expensive operations */
  CRITICAL: {
    windowMs: 300000,
    maxRequests: 5 * rateLimitMultiplier,
  },

  /** 10 requests per second - burst protection */
  BURST: {
    windowMs: 1000,
    maxRequests: 10 * rateLimitMultiplier,
  },

  /** 100 requests per minute, keyed by IP - for public endpoints */
  AGGRESSIVE: {
    windowMs: 60000,
    maxRequests: 100 * rateLimitMultiplier,
    keyGenerator: getIpKey,
  },
} as const;

// Freeze presets to prevent accidental mutation of security-critical thresholds
// Note: `as const` makes the type readonly; Object.freeze adds runtime immutability for computed values
Object.freeze(RateLimitPresets);
Object.values(RateLimitPresets).forEach(Object.freeze);

/**
 * Cost-based rate limiting for expensive operations
 */
export interface CostBasedRateLimitConfig {
  windowMs: number;
  maxCost: number; // Maximum total cost in the window
  getCost: (request: Request) => number | Promise<number>;
}

const costLimitStore = new Map<string, { totalCost: number; resetAt: number }>();

/**
 * Check cost-based rate limit
 */
export async function checkCostBasedRateLimit(
  request: Request,
  config: CostBasedRateLimitConfig,
): Promise<{
  allowed: boolean;
  remaining: number;
  retryAfter?: number;
}> {
  const key = getDefaultKey(request);
  const now = Date.now();
  const cost = await config.getCost(request);

  let entry = costLimitStore.get(key);

  if (!entry || entry.resetAt < now) {
    entry = {
      totalCost: 0,
      resetAt: now + config.windowMs,
    };
    costLimitStore.set(key, entry);
  }

  entry.totalCost += cost;

  const allowed = entry.totalCost <= config.maxCost;
  const remaining = Math.max(0, config.maxCost - entry.totalCost);
  const retryAfter = allowed ? undefined : Math.ceil((entry.resetAt - now) / 1000);

  if (!allowed) {
    logger.warn("Cost-based rate limit exceeded", {
      key: maskKeyForLogging(key),
      cost,
      totalCost: entry.totalCost,
      maxCost: config.maxCost,
    });
  }

  return {
    allowed,
    remaining,
    retryAfter,
  };
}

/**
 * Clean up cost limit store periodically
 */
const costLimitCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of costLimitStore.entries()) {
    if (entry.resetAt < now) {
      costLimitStore.delete(key);
    }
  }
}, 60000);
unrefNodeTimer(costLimitCleanupTimer);
