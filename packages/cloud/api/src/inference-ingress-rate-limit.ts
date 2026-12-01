/**
 * Provides the inference shell's bounded pre-authentication flood backstop.
 * Cloudflare's machine-local counter is primary, with a short deadline and a
 * bounded per-isolate fallback so a platform stall cannot delay inference.
 */

import { getRequestIp } from "@elizaos/cloud-shared/lib/middleware/rate-limit-hono-cloudflare";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import {
  afterInferenceBody,
  inferenceBodyOpen,
} from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import type {
  AppEnv,
  RuntimeRateLimitBinding,
} from "@elizaos/cloud-shared/types/cloud-worker-env";
import type { MiddlewareHandler } from "hono";
import { recordInferenceEntryPhase } from "./inference-entry-timing";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 600;
const MAX_KEYS = 4_096;
const NATIVE_DEADLINE_MS = 20;

interface InferenceIngressBucket {
  count: number;
  resetAt: number;
  deniedByNative?: boolean;
}

type NativeOutcome =
  | { kind: "decision"; success: boolean }
  | { kind: "failure"; error: unknown }
  | { kind: "timeout" };

const buckets = new Map<string, InferenceIngressBucket>();

function makeRoom(): void {
  if (buckets.size < MAX_KEYS) return;
  const leastRecentlyUsedKey = buckets.keys().next().value;
  if (leastRecentlyUsedKey !== undefined) buckets.delete(leastRecentlyUsedKey);
}

function consumeFallback(key: string, now: number): InferenceIngressBucket {
  const current = buckets.get(key);
  if (current && current.resetAt > now) {
    buckets.delete(key);
    current.count += 1;
    buckets.set(key, current);
    return current;
  }

  if (current) buckets.delete(key);
  makeRoom();
  const bucket = { count: 1, resetAt: now + WINDOW_MS };
  buckets.set(key, bucket);
  return bucket;
}

function nativeDecision(
  binding: RuntimeRateLimitBinding,
  key: string,
): Promise<NativeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observed = Promise.resolve()
    .then(() => binding.limit({ key }))
    .then<NativeOutcome, NativeOutcome>(
      ({ success }) => ({ kind: "decision", success }),
      (error: unknown) => ({ kind: "failure", error }),
    );
  const timeout = new Promise<NativeOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), NATIVE_DEADLINE_MS);
  });
  return Promise.race([observed, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rejects sustained per-IP inference floods before route authentication. */
export function inferenceIngressRateLimit(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    // CORS preflight does not enter route authentication and must not consume a
    // caller's billable-request ingress budget.
    if (c.req.method === "OPTIONS") {
      await next();
      return;
    }

    const ingressStartedAt = performance.now();
    recordInferenceEntryPhase({
      environment: c.env?.ENVIRONMENT,
      traceId: c.get("traceId"),
      path: c.req.path,
      phase: "ingress_enter",
      durationMs: 0,
      outcome: "entered",
    });
    let ingress: "decision" | "failure" | "timeout" | "absent" = "absent";
    const key = `inference:${getRequestIp(c) ?? "unknown"}`;
    const binding = c.env?.GLOBAL_RATE_LIMITER;
    let policy = "cloudflare-native";
    let allowed: boolean;
    let retryAfter = Math.ceil(WINDOW_MS / 1_000);

    let lifetime: { waitUntil(task: Promise<unknown>): void } | undefined;
    try {
      lifetime = c.executionCtx;
    } catch {
      lifetime = undefined;
    }
    if (binding && lifetime && inferenceBodyOpen(lifetime)) {
      const bucket = consumeFallback(key, Date.now());
      allowed = bucket.count <= MAX_REQUESTS && !bucket.deniedByNative;
      policy = "worker-isolate-observed";
      retryAfter = Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000));
      afterInferenceBody(lifetime, async () => {
        const outcome = await nativeDecision(binding, key);
        if (outcome.kind === "decision" && !outcome.success)
          bucket.deniedByNative = true;
      });
    } else if (binding) {
      const outcome = await nativeDecision(binding, key);
      ingress = outcome.kind;
      if (outcome.kind === "decision") {
        allowed = outcome.success;
      } else {
        policy = "worker-isolate-fallback";
        logger.warn(
          "[InferenceIngress] Native rate limiter unavailable; using local fallback",
          {
            requestId: c.get("requestId") ?? null,
            traceId: c.get("traceId") ?? null,
            failure:
              outcome.kind === "timeout"
                ? `deadline_exceeded_${NATIVE_DEADLINE_MS}ms`
                : errorDetail(outcome.error),
          },
        );
        const bucket = consumeFallback(key, Date.now());
        allowed = bucket.count <= MAX_REQUESTS;
        retryAfter = Math.max(
          1,
          Math.ceil((bucket.resetAt - Date.now()) / 1_000),
        );
      }
    } else {
      policy = "worker-isolate-fallback";
      const bucket = consumeFallback(key, Date.now());
      allowed = bucket.count <= MAX_REQUESTS;
      retryAfter = Math.max(
        1,
        Math.ceil((bucket.resetAt - Date.now()) / 1_000),
      );
    }

    recordInferenceEntryPhase({
      environment: c.env?.ENVIRONMENT,
      traceId: c.get("traceId"),
      path: c.req.path,
      phase: "ingress_decision",
      durationMs: performance.now() - ingressStartedAt,
      outcome: allowed ? "allowed" : "denied",
      ingress,
    });
    if (allowed) {
      await next();
      return;
    }

    return c.json(
      {
        success: false,
        error: "Too many requests",
        code: "rate_limit_exceeded" as const,
        message: `Inference ingress limit exceeded. Maximum ${MAX_REQUESTS} requests per minute.`,
        retryAfter,
        retryAfterSeconds: retryAfter,
      },
      429,
      {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Limit": String(MAX_REQUESTS),
        "X-RateLimit-Policy": policy,
      },
    );
  };
}

/** Test-only reset for deterministic process-local middleware coverage. */
export function _resetInferenceIngressRateLimit(): void {
  buckets.clear();
}
