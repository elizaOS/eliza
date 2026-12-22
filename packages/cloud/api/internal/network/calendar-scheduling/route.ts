/**
 * POST /api/internal/network/calendar-scheduling
 *
 * Implements the exact bilateral proof + anonymous 8-day free/busy contract
 * required by The Network (`packages/network/service/calendar-scheduling.ts`
 * and `spec/calendarFreeBusy.md`):
 * 1. Authenticated with `NETWORK_CALENDAR_FREE_BUSY_SECRET` (must be >= 32 bytes
 *    and distinct from `SERVICE_TURN_SECRET`).
 * 2. Verifies active OWNER-role Google Calendar credentials in `platform_credentials`
 *    and proves current adult + local `CALENDAR` opt-in with Network's own
 *    `POST /internal/calendar-scheduling-owner`.
 * 3. Queries Google Calendar FreeBusy API (`fetchManagedGoogleCalendarFreeBusy`),
 *    clips straddling intervals to `[coverage.start, coverage.end]`, merges
 *    overlaps, enforces the <= 256 interval ceiling, and returns ONLY anonymous
 *    `{ start, end }` busy blocks with ZERO event titles, descriptions, or attendees.
 */

import {
  fetchManagedGoogleCalendarFreeBusy,
  type ManagedGoogleFreeBusyInterval,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import {
  isOpenNetworkAdmissionPolicy,
  parseNetworkAdmissionPolicy,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-admission";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import {
  NETWORK_APP_IDS,
  type NetworkAppId,
} from "@elizaos/plugin-network/contract";
import {
  SVC_MIN_SECRET,
  svcSign,
  svcVerify,
} from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import {
  hasCalendarFreeBusyScope,
  listActiveGoogleOwnerCredentials,
  NETWORK_GOOGLE_MAX_BODY_BYTES,
  type NetworkGoogleOwnerCredential,
  readBoundedBody,
  sha256Hex,
} from "../_google-bridge";

export const CALENDAR_SCHEDULING_PATH =
  "/api/internal/network/calendar-scheduling";
export const CALENDAR_OWNER_PROOF_PATH = "/internal/calendar-scheduling-owner";
export const CALENDAR_SCHEDULING_PURPOSE = "network-scheduling-free-busy-v1";
export const CALENDAR_SOURCE = "google_calendar";
export const CALENDAR_COVERAGE_MAX_MS = 8 * 86_400_000;
export const CALENDAR_BUSY_INTERVAL_LIMIT = 256;
export const CALENDAR_AUTHORITY_LIFETIME_MS = 30_000;

const CALENDAR_GRANT_TTL_MS = 5 * 60_000;
const CALENDAR_PROOF_TTL_MS = 29_000;
const OWNER_PROOF_TIMEOUT_MS = 2_000;

const APPS = new Set<string>(NETWORK_APP_IDS);
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOUNDED_ID = /^[^\s\p{Cc}]{1,128}$/u;

interface CalendarPreloadRequest {
  app: NetworkAppId;
  personId: string;
  memberId: string;
  purpose: typeof CALENDAR_SCHEDULING_PURPOSE;
  nonce: string;
  coverage: ManagedGoogleFreeBusyInterval;
}

interface VerifiedCalendarOwnerProof {
  app: NetworkAppId;
  personId: string;
  memberId: string;
  issuedAt: number;
  expiresAt: number;
}

export interface CalendarSchedulingDeps {
  now?: () => number;
  randomUuid?: () => string;
  listCredentials?: typeof listActiveGoogleOwnerCredentials;
  fetchFreeBusy?: typeof fetchManagedGoogleCalendarFreeBusy;
  fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parsePreloadRequest(
  value: unknown,
): CalendarPreloadRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).sort().join() !==
      "app,coverage,memberId,nonce,personId,purpose" ||
    typeof v.app !== "string" ||
    !APPS.has(v.app) ||
    typeof v.personId !== "string" ||
    !BOUNDED_ID.test(v.personId) ||
    typeof v.memberId !== "string" ||
    !BOUNDED_ID.test(v.memberId) ||
    v.purpose !== CALENDAR_SCHEDULING_PURPOSE ||
    typeof v.nonce !== "string" ||
    !UUID.test(v.nonce) ||
    !v.coverage ||
    typeof v.coverage !== "object" ||
    Array.isArray(v.coverage)
  ) {
    return undefined;
  }
  const cov = v.coverage as Record<string, unknown>;
  if (
    Object.keys(cov).sort().join() !== "end,start" ||
    !isSafeTimestamp(cov.start) ||
    !isSafeTimestamp(cov.end) ||
    cov.start >= cov.end ||
    cov.end - cov.start > CALENDAR_COVERAGE_MAX_MS
  ) {
    return undefined;
  }
  return {
    app: v.app as NetworkAppId,
    personId: v.personId,
    memberId: v.memberId,
    purpose: CALENDAR_SCHEDULING_PURPOSE,
    nonce: v.nonce,
    coverage: { start: cov.start, end: cov.end },
  };
}

function parseNetworkServiceOrigin(
  rawUrl: string | undefined,
  allowLoopbackHttp: boolean,
): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]";
    const protocolOk = isLoopback
      ? allowLoopbackHttp &&
        (parsed.protocol === "http:" || parsed.protocol === "https:")
      : parsed.protocol === "https:";
    if (
      !protocolOk ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== "/"
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Clips raw Google busy intervals to `[coverage.start, coverage.end]`, drops
 * out-of-window blocks, sorts ascending, and merges overlapping/adjacent blocks.
 */
export function clipAndMergeBusyIntervals(
  intervals: readonly ManagedGoogleFreeBusyInterval[],
  coverage: ManagedGoogleFreeBusyInterval,
): ManagedGoogleFreeBusyInterval[] {
  const clipped: ManagedGoogleFreeBusyInterval[] = [];
  for (const item of intervals) {
    const start = Math.max(item.start, coverage.start);
    const end = Math.min(item.end, coverage.end);
    if (start < end) {
      clipped.push({ start, end });
    }
  }
  clipped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ManagedGoogleFreeBusyInterval[] = [];
  for (const block of clipped) {
    const previous = merged[merged.length - 1];
    if (previous && block.start <= previous.end) {
      previous.end = Math.max(previous.end, block.end);
    } else {
      merged.push({ start: block.start, end: block.end });
    }
  }
  return merged;
}

async function verifyOwnerWithNetwork(args: {
  networkOrigin: string;
  secret: string;
  request: CalendarPreloadRequest;
  credential: NetworkGoogleOwnerCredential;
  now: () => number;
  randomUuid: () => string;
  fetchImpl: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
}): Promise<VerifiedCalendarOwnerProof | null> {
  const startedAt = args.now();
  if (!isSafeTimestamp(startedAt)) return null;
  const nonce = args.randomUuid();
  const id = `calendar-owner:${nonce}`;
  const body = JSON.stringify({
    app: args.request.app,
    e164: args.credential.phoneNumber,
    organizationId: args.credential.organizationId,
    userId: args.credential.userId,
    connectionId: args.credential.connectionId,
    purpose: CALENDAR_SCHEDULING_PURPOSE,
    nonce,
  });
  const headers = await svcSign(args.secret, {
    method: "POST",
    path: CALENDAR_OWNER_PROOF_PATH,
    id,
    body,
    nowS: Math.floor(startedAt / 1000),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OWNER_PROOF_TIMEOUT_MS);
  try {
    const response = await args.fetchImpl(
      `${args.networkOrigin}${CALENDAR_OWNER_PROOF_PATH}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body,
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
      },
    );
    if (response.status !== 200 || response.redirected) return null;
    const raw = await readBoundedBody(
      response as unknown as Request,
      NETWORK_GOOGLE_MAX_BODY_BYTES,
    );
    if (raw === "too_large" || raw === "invalid_utf8") return null;
    const checkedAt = args.now();
    if (!isSafeTimestamp(checkedAt) || checkedAt < startedAt) return null;
    const verified = await svcVerify(args.secret, {
      method: "POST",
      path: CALENDAR_OWNER_PROOF_PATH,
      headers: response.headers,
      body: raw,
      nowS: Math.floor(checkedAt / 1000),
    });
    if (!verified.ok || verified.id !== `${id}:proof`) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).sort().join() !==
        "app,expiresAt,issuedAt,memberId,personId,purpose,requestSha256"
    ) {
      return null;
    }
    const expectedHash = await sha256Hex(body);
    if (
      parsed.app !== args.request.app ||
      parsed.personId !== args.request.personId ||
      parsed.memberId !== args.request.memberId ||
      parsed.purpose !== CALENDAR_SCHEDULING_PURPOSE ||
      parsed.requestSha256 !== expectedHash ||
      !isSafeTimestamp(parsed.issuedAt) ||
      !isSafeTimestamp(parsed.expiresAt) ||
      parsed.issuedAt > checkedAt ||
      checkedAt >= parsed.expiresAt ||
      parsed.expiresAt - parsed.issuedAt > CALENDAR_AUTHORITY_LIFETIME_MS
    ) {
      return null;
    }
    return {
      app: args.request.app,
      personId: args.request.personId,
      memberId: args.request.memberId,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function noStoreJson(
  body: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export function createCalendarSchedulingApp(
  deps: CalendarSchedulingDeps = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const nowFn = deps.now ?? (() => Date.now());
  const randomUuid = deps.randomUuid ?? (() => crypto.randomUUID());
  const listCredentials =
    deps.listCredentials ?? listActiveGoogleOwnerCredentials;
  const fetchFreeBusy =
    deps.fetchFreeBusy ?? fetchManagedGoogleCalendarFreeBusy;
  const fetchImpl = deps.fetchImpl ?? fetch;

  app.post("/", async (c) => {
    const url = new URL(c.req.url);
    if (url.search) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        400,
      );
    }

    const secret = c.env.NETWORK_CALENDAR_FREE_BUSY_SECRET;
    if (
      typeof secret !== "string" ||
      secret.length < SVC_MIN_SECRET ||
      secret === c.env.SERVICE_TURN_SECRET
    ) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const allowLoopback =
      c.env.ENVIRONMENT !== "production" && c.env.ENVIRONMENT !== "staging";
    const networkOrigin = parseNetworkServiceOrigin(
      c.env.NETWORK_SERVICE_URL,
      allowLoopback,
    );
    if (!networkOrigin) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const rawBody = await readBoundedBody(
      c.req.raw,
      NETWORK_GOOGLE_MAX_BODY_BYTES,
    );
    if (rawBody === "too_large") {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        413,
      );
    }
    if (rawBody === "invalid_utf8") {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        400,
      );
    }

    const checkedAt = nowFn();
    if (!isSafeTimestamp(checkedAt)) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const verified = await svcVerify(secret, {
      method: "POST",
      path: CALENDAR_SCHEDULING_PATH,
      headers: c.req.raw.headers,
      body: rawBody,
      nowS: Math.floor(checkedAt / 1000),
    });
    if (!verified.ok) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        verified.reason === "no_secret" ? 503 : 401,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        400,
      );
    }

    const req = parsePreloadRequest(parsedJson);
    if (!req || verified.id !== `calendar-read:${req.nonce}`) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        400,
      );
    }

    const policy =
      c.env.NETWORK_OWNED_INGRESS_POLICY !== undefined
        ? parseNetworkAdmissionPolicy(c.env.NETWORK_OWNED_INGRESS_POLICY)
        : undefined;
    if (c.env.NETWORK_OWNED_INGRESS_POLICY !== undefined && !policy) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        403,
      );
    }

    let candidates: NetworkGoogleOwnerCredential[];
    try {
      candidates = (
        await listCredentials({
          ...(policy && !isOpenNetworkAdmissionPolicy(policy)
            ? {
                userId: policy.userId,
                organizationId: policy.organizationId,
                phoneNumber: policy.phoneNumber,
              }
            : {}),
          limit: 25,
        })
      ).filter((cred) => hasCalendarFreeBusyScope(cred.scopes));
    } catch {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    let matchedCredential: NetworkGoogleOwnerCredential | undefined;
    let ownerProof: VerifiedCalendarOwnerProof | undefined;
    for (const candidate of candidates) {
      const proof = await verifyOwnerWithNetwork({
        networkOrigin,
        secret,
        request: req,
        credential: candidate,
        now: nowFn,
        randomUuid,
        fetchImpl,
      });
      if (proof) {
        matchedCredential = candidate;
        ownerProof = proof;
        break;
      }
    }
    if (!matchedCredential || !ownerProof) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        403,
      );
    }

    let freeBusyResult: Awaited<
      ReturnType<typeof fetchManagedGoogleCalendarFreeBusy>
    >;
    try {
      freeBusyResult = await fetchFreeBusy({
        organizationId: matchedCredential.organizationId,
        userId: matchedCredential.userId,
        side: "owner",
        grantId: matchedCredential.connectionId,
        calendarId: "primary",
        timeMin: new Date(req.coverage.start).toISOString(),
        timeMax: new Date(req.coverage.end).toISOString(),
      });
    } catch {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const busy = clipAndMergeBusyIntervals(freeBusyResult.busy, req.coverage);
    if (busy.length > CALENDAR_BUSY_INTERVAL_LIMIT) {
      // Never truncate busy intervals; incomplete coverage must stay unknown.
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const observedAt = nowFn();
    if (
      !isSafeTimestamp(observedAt) ||
      observedAt < checkedAt ||
      observedAt >= ownerProof.expiresAt
    ) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const expiresAt = Math.min(
      observedAt + CALENDAR_PROOF_TTL_MS,
      ownerProof.expiresAt,
    );
    if (
      expiresAt <= observedAt ||
      expiresAt - observedAt > CALENDAR_AUTHORITY_LIFETIME_MS
    ) {
      return noStoreJson(
        JSON.stringify({ error: "calendar_authority_unavailable" }),
        503,
      );
    }

    const grantedAt = Math.min(
      observedAt,
      Math.max(0, matchedCredential.linkedAt.getTime()),
    );
    const tokenExpiryMs = matchedCredential.tokenExpiresAt?.getTime();
    const grantExpiresAt = Math.max(
      expiresAt,
      tokenExpiryMs && tokenExpiryMs > observedAt
        ? Math.min(observedAt + CALENDAR_GRANT_TTL_MS, tokenExpiryMs)
        : observedAt + CALENDAR_GRANT_TTL_MS,
    );

    const sourceScope = {
      app: req.app,
      memberId: req.memberId,
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      provider: CALENDAR_SOURCE,
      connectionId: matchedCredential.connectionId,
    };
    const reply = {
      app: req.app,
      personId: req.personId,
      memberId: req.memberId,
      purpose: CALENDAR_SCHEDULING_PURPOSE,
      requestSha256: await sha256Hex(rawBody),
      issuedAt: observedAt,
      expiresAt,
      grant: {
        ...sourceScope,
        active: true as const,
        grantedAt,
        expiresAt: grantExpiresAt,
      },
      observation: {
        ...sourceScope,
        observedAt,
        coverage: req.coverage,
        busy,
      },
    };
    const replyBody = JSON.stringify(reply);
    const replyHeaders = await svcSign(secret, {
      method: "POST",
      path: CALENDAR_SCHEDULING_PATH,
      id: `${verified.id}:proof`,
      body: replyBody,
      nowS: Math.floor(observedAt / 1000),
    });
    return noStoreJson(replyBody, 200, replyHeaders);
  });

  return app;
}

const app = createCalendarSchedulingApp();
export default app;
