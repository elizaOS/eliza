/**
 * POST /api/internal/network/profile-review-source
 *
 * Signed internal bridge between The Network and Eliza Cloud's Google OAuth
 * vault (`platform_credentials` + `agent-google-connector`).
 *
 * Supports two strict `SERVICE_TURN_SECRET`-authenticated operations:
 * 1. Source Authorization Proof (`ProfileReviewSourceRequest` from Network's
 *    `profile-review-factory.ts`): verifies live active OWNER-role Google
 *    connection & scope in `platform_credentials` and returns an exact 12-key
 *    signed `ProfileReviewSourceProof`.
 * 2. Bounded Profile Suggestion Scan (`action: "scan"` for Network's 1-tap
 *    Google `/connect` flow -> `ProfileSuggestions`): scans bounded Gmail
 *    metadata headers and/or Calendar feed + free/busy via `agent-google-connector`
 *    and returns structured, privacy-safe `SourceSuggestion[]` with ZERO raw
 *    email bodies or raw calendar event titles.
 */

import {
  fetchManagedGoogleCalendarFeed,
  fetchManagedGoogleCalendarFreeBusy,
  fetchManagedGoogleGmailSearch,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import {
  networkPolicyAllowsPhone,
  parseNetworkAdmissionPolicy,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-admission";
import { personalSharedAgentId } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-identity";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import {
  NETWORK_APP_IDS,
  type NetworkAppId,
  parseNetworkRouteAuthorityV1,
} from "@elizaos/plugin-network/contract";
import {
  SVC_MIN_SECRET,
  svcSign,
  svcVerify,
} from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import {
  buildNetworkGmailScanQueries,
  dedupeGmailMessages,
  extractPrivacySafeProfileSuggestions,
  findActiveGoogleOwnerCredentialById,
  hasCalendarFeedScope,
  hasCalendarFreeBusyScope,
  hasScopeForProfileSource,
  listActiveGoogleOwnerCredentials,
  NETWORK_COLLECTION_MAX_WINDOW_MS,
  NETWORK_COLLECTION_RETENTION_MS,
  NETWORK_GOOGLE_MAX_BODY_BYTES,
  type NetworkGoogleOwnerCredential,
  type NetworkProfileSuggestionKind,
  type NetworkProfileSuggestionSource,
  readBoundedBody,
  sha256Hex,
} from "../_google-bridge";

export const PROFILE_REVIEW_SOURCE_PATH =
  "/api/internal/network/profile-review-source";

const SOURCE_PROOF_TTL_MS = 4_000;
const SCAN_PROOF_TTL_MS = 60_000;
const MAX_GMAIL_SCAN_MESSAGES = 60;
const MAX_CALENDAR_SCAN_EVENTS = 150;
const MAX_FREE_BUSY_CHUNK_MS = 8 * 86_400_000;

const UUID_V1_5 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_ANY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const E164 = /^\+[1-9]\d{6,14}$/u;
const APPS = new Set<string>(NETWORK_APP_IDS);

interface ParsedSourceProofRequest {
  version: 1;
  review: {
    version: 1;
    channel: "blooio" | "twilio";
    messageId: string;
    app: NetworkAppId;
    memberId: string;
    batchId: string;
    action: "preview" | "decide" | "delete" | "collect";
    commandSha256: string;
    networkAuthority: NonNullable<
      ReturnType<typeof parseNetworkRouteAuthorityV1>
    >;
    requestNonce: string;
  };
  personId: string;
  consent: {
    connectionId: string;
    source: NetworkProfileSuggestionSource;
    windowStart: number;
    windowEnd: number;
    timezone: string;
    allowedKinds: NetworkProfileSuggestionKind[];
    retainOnDisconnect: boolean;
  };
}

interface ParsedSourceScanRequest {
  version: 1;
  action: "scan";
  personId: string;
  app: NetworkAppId;
  phoneNumber: string;
  connectionId?: string;
  sources: NetworkProfileSuggestionSource[];
  windowStart: number;
  windowEnd: number;
  timezone: string;
  allowedKinds: NetworkProfileSuggestionKind[];
  retainOnDisconnect: boolean;
  requestNonce: string;
}

export interface ProfileReviewSourceDeps {
  now?: () => number;
  findCredentialById?: (
    connectionId: string,
  ) => Promise<NetworkGoogleOwnerCredential | null>;
  listCredentials?: typeof listActiveGoogleOwnerCredentials;
  fetchGmailSearch?: typeof fetchManagedGoogleGmailSearch;
  fetchCalendarFeed?: typeof fetchManagedGoogleCalendarFeed;
  fetchCalendarFreeBusy?: typeof fetchManagedGoogleCalendarFreeBusy;
}

function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !timeZone || timeZone.length > 100) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function parseAllowedKinds(
  value: unknown,
): NetworkProfileSuggestionKind[] | undefined {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > 3 ||
    new Set(value).size !== value.length
  ) {
    return undefined;
  }
  if (
    value.some(
      (k) => k !== "interest" && k !== "goal" && k !== "availability_pattern",
    )
  ) {
    return undefined;
  }
  return value as NetworkProfileSuggestionKind[];
}

function parseOwnerReviewRequest(
  value: unknown,
): ParsedSourceProofRequest["review"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  const expectedKeys = [
    "version",
    "channel",
    "messageId",
    "app",
    "memberId",
    "batchId",
    "action",
    "commandSha256",
    "networkAuthority",
    "requestNonce",
  ];
  if (
    Object.keys(v).length !== expectedKeys.length ||
    Object.keys(v).some((k) => !expectedKeys.includes(k))
  ) {
    return undefined;
  }
  const authority = parseNetworkRouteAuthorityV1(v.networkAuthority);
  if (
    v.version !== 1 ||
    (v.channel !== "blooio" && v.channel !== "twilio") ||
    typeof v.messageId !== "string" ||
    !/^[A-Za-z0-9_:.-]{1,200}$/.test(v.messageId) ||
    typeof v.app !== "string" ||
    !APPS.has(v.app) ||
    typeof v.memberId !== "string" ||
    !/^[A-Za-z0-9_:-]{1,128}$/.test(v.memberId) ||
    typeof v.batchId !== "string" ||
    !UUID_V1_5.test(v.batchId) ||
    !["preview", "decide", "delete", "collect"].includes(String(v.action)) ||
    typeof v.commandSha256 !== "string" ||
    !HEX64.test(v.commandSha256) ||
    !authority ||
    typeof v.requestNonce !== "string" ||
    !UUID_V1_5.test(v.requestNonce)
  ) {
    return undefined;
  }
  return {
    version: 1,
    channel: v.channel,
    messageId: v.messageId,
    app: v.app as NetworkAppId,
    memberId: v.memberId,
    batchId: v.batchId,
    action: v.action as ParsedSourceProofRequest["review"]["action"],
    commandSha256: v.commandSha256,
    networkAuthority: authority,
    requestNonce: v.requestNonce,
  };
}

function parseSourceProofRequest(
  value: unknown,
): ParsedSourceProofRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).sort().join() !== "consent,personId,review,version" ||
    v.version !== 1 ||
    typeof v.personId !== "string" ||
    !UUID_V1_5.test(v.personId) ||
    !v.consent ||
    typeof v.consent !== "object" ||
    Array.isArray(v.consent)
  ) {
    return undefined;
  }
  const review = parseOwnerReviewRequest(v.review);
  if (!review) return undefined;
  const c = v.consent as Record<string, unknown>;
  const allowedKinds = parseAllowedKinds(c.allowedKinds);
  if (
    Object.keys(c).sort().join() !==
      "allowedKinds,connectionId,retainOnDisconnect,source,timezone,windowEnd,windowStart" ||
    typeof c.connectionId !== "string" ||
    !UUID_V1_5.test(c.connectionId) ||
    (c.source !== "gmail" && c.source !== "google_calendar") ||
    !Number.isSafeInteger(c.windowStart) ||
    !Number.isSafeInteger(c.windowEnd) ||
    (c.windowStart as number) < 0 ||
    (c.windowStart as number) >= (c.windowEnd as number) ||
    (c.windowEnd as number) - (c.windowStart as number) >
      NETWORK_COLLECTION_MAX_WINDOW_MS ||
    !isValidTimeZone(c.timezone) ||
    typeof c.retainOnDisconnect !== "boolean" ||
    !allowedKinds
  ) {
    return undefined;
  }
  return {
    version: 1,
    review,
    personId: v.personId,
    consent: {
      connectionId: c.connectionId,
      source: c.source,
      windowStart: c.windowStart as number,
      windowEnd: c.windowEnd as number,
      timezone: c.timezone,
      allowedKinds,
      retainOnDisconnect: c.retainOnDisconnect,
    },
  };
}

function parseSourceScanRequest(
  value: unknown,
): ParsedSourceScanRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (v.action !== "scan" || v.version !== 1) return undefined;
  const allowedKeys = new Set([
    "version",
    "action",
    "personId",
    "app",
    "phoneNumber",
    "connectionId",
    "sources",
    "windowStart",
    "windowEnd",
    "timezone",
    "allowedKinds",
    "retainOnDisconnect",
    "requestNonce",
  ]);
  if (Object.keys(v).some((k) => !allowedKeys.has(k))) return undefined;
  const allowedKinds = parseAllowedKinds(v.allowedKinds);
  if (
    typeof v.personId !== "string" ||
    !UUID_ANY.test(v.personId) ||
    typeof v.app !== "string" ||
    !APPS.has(v.app) ||
    typeof v.phoneNumber !== "string" ||
    !E164.test(v.phoneNumber) ||
    (v.connectionId !== undefined &&
      (typeof v.connectionId !== "string" || !UUID_ANY.test(v.connectionId))) ||
    !Array.isArray(v.sources) ||
    !v.sources.length ||
    v.sources.length > 2 ||
    new Set(v.sources).size !== v.sources.length ||
    v.sources.some((s) => s !== "gmail" && s !== "google_calendar") ||
    !Number.isSafeInteger(v.windowStart) ||
    !Number.isSafeInteger(v.windowEnd) ||
    (v.windowStart as number) < 0 ||
    (v.windowStart as number) >= (v.windowEnd as number) ||
    (v.windowEnd as number) - (v.windowStart as number) >
      NETWORK_COLLECTION_MAX_WINDOW_MS ||
    !isValidTimeZone(v.timezone) ||
    typeof v.retainOnDisconnect !== "boolean" ||
    typeof v.requestNonce !== "string" ||
    !UUID_ANY.test(v.requestNonce) ||
    !allowedKinds
  ) {
    return undefined;
  }
  return {
    version: 1,
    action: "scan",
    personId: v.personId,
    app: v.app as NetworkAppId,
    phoneNumber: v.phoneNumber,
    ...(v.connectionId !== undefined
      ? { connectionId: v.connectionId as string }
      : {}),
    sources: v.sources as NetworkProfileSuggestionSource[],
    windowStart: v.windowStart as number,
    windowEnd: v.windowEnd as number,
    timezone: v.timezone,
    allowedKinds,
    retainOnDisconnect: v.retainOnDisconnect,
    requestNonce: v.requestNonce,
  };
}

function credentialMatchesOptionalPolicy(
  cred: NetworkGoogleOwnerCredential,
  rawPolicy: string | undefined,
): boolean {
  if (rawPolicy === undefined) return true;
  const policy = parseNetworkAdmissionPolicy(rawPolicy);
  if (!policy) return false;
  return (
    (policy.userId === "*" || cred.userId === policy.userId) &&
    (policy.organizationId === "*" ||
      cred.organizationId === policy.organizationId) &&
    networkPolicyAllowsPhone(policy, cred.phoneNumber)
  );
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

export function createProfileReviewSourceApp(
  deps: ProfileReviewSourceDeps = {},
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const nowFn = deps.now ?? (() => Date.now());
  const findCredentialById =
    deps.findCredentialById ?? findActiveGoogleOwnerCredentialById;
  const listCredentials =
    deps.listCredentials ?? listActiveGoogleOwnerCredentials;
  const fetchGmailSearch =
    deps.fetchGmailSearch ?? fetchManagedGoogleGmailSearch;
  const fetchCalendarFeed =
    deps.fetchCalendarFeed ?? fetchManagedGoogleCalendarFeed;
  const fetchCalendarFreeBusy =
    deps.fetchCalendarFreeBusy ?? fetchManagedGoogleCalendarFreeBusy;

  app.post("/", async (c) => {
    const url = new URL(c.req.url);
    if (url.search) {
      return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
    }
    const secret = c.env.SERVICE_TURN_SECRET;
    if (typeof secret !== "string" || secret.length < SVC_MIN_SECRET) {
      return noStoreJson(JSON.stringify({ error: "no_secret" }), 503);
    }
    const rawBody = await readBoundedBody(
      c.req.raw,
      NETWORK_GOOGLE_MAX_BODY_BYTES,
    );
    if (rawBody === "too_large") {
      return noStoreJson(JSON.stringify({ error: "payload_too_large" }), 413);
    }
    if (rawBody === "invalid_utf8") {
      return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
    }
    const checkedAt = nowFn();
    if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) {
      return noStoreJson(JSON.stringify({ error: "source_unavailable" }), 503);
    }
    const verified = await svcVerify(secret, {
      method: "POST",
      path: PROFILE_REVIEW_SOURCE_PATH,
      headers: c.req.raw.headers,
      body: rawBody,
      nowS: Math.floor(checkedAt / 1000),
    });
    if (!verified.ok) {
      return noStoreJson(
        JSON.stringify({ error: verified.reason }),
        verified.reason === "no_secret" ? 503 : 401,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
    }

    // ---- Contract 1: Exact ProfileReviewSourceRequest -> ProfileReviewSourceProof ----
    const proofReq = parseSourceProofRequest(parsed);
    if (proofReq) {
      const expectedId = `${proofReq.review.messageId}:suggestions:source:${proofReq.review.requestNonce}`;
      if (verified.id !== expectedId) {
        return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
      }
      let credential: NetworkGoogleOwnerCredential | null;
      try {
        credential = await findCredentialById(proofReq.consent.connectionId);
      } catch {
        return noStoreJson(
          JSON.stringify({ error: "source_unavailable" }),
          503,
        );
      }
      if (
        !credential ||
        !credentialMatchesOptionalPolicy(
          credential,
          c.env.NETWORK_OWNED_INGRESS_POLICY,
        ) ||
        !hasScopeForProfileSource(credential.scopes, proofReq.consent.source)
      ) {
        return noStoreJson(
          JSON.stringify({ error: "source_authorization_denied" }),
          403,
        );
      }
      const issuedAt = nowFn();
      if (!Number.isSafeInteger(issuedAt) || issuedAt < checkedAt) {
        return noStoreJson(
          JSON.stringify({ error: "source_unavailable" }),
          503,
        );
      }
      const expiresAt = issuedAt + SOURCE_PROOF_TTL_MS;
      const proof = {
        version: 1 as const,
        purpose: "network-profile-learning-source-v1" as const,
        requestSha256: await sha256Hex(rawBody),
        requestNonce: proofReq.review.requestNonce,
        userId: credential.userId,
        organizationId: credential.organizationId,
        personId: proofReq.personId,
        app: proofReq.review.app,
        chatId: personalSharedAgentId({
          userId: credential.userId,
          organizationId: credential.organizationId,
        }),
        issuedAt,
        expiresAt,
        pendingExpiresAt: Math.max(
          expiresAt,
          issuedAt + NETWORK_COLLECTION_RETENTION_MS,
        ),
      };
      const body = JSON.stringify(proof);
      const headers = await svcSign(secret, {
        method: "POST",
        path: PROFILE_REVIEW_SOURCE_PATH,
        id: `${verified.id}:proof`,
        body,
        nowS: Math.floor(issuedAt / 1000),
      });
      return noStoreJson(body, 200, headers);
    }

    // ---- Contract 2: Bounded Gmail + Calendar Profile Suggestion Scan ----
    const scanReq = parseSourceScanRequest(parsed);
    if (!scanReq) {
      return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
    }
    if (verified.id !== `profile-scan:${scanReq.requestNonce}`) {
      return noStoreJson(JSON.stringify({ error: "invalid_request" }), 400);
    }

    let candidates: NetworkGoogleOwnerCredential[];
    try {
      candidates = await listCredentials({
        phoneNumber: scanReq.phoneNumber,
        ...(scanReq.connectionId ? { connectionId: scanReq.connectionId } : {}),
        limit: 10,
      });
    } catch {
      return noStoreJson(JSON.stringify({ error: "source_unavailable" }), 503);
    }
    const credential = candidates.find(
      (candidate) =>
        credentialMatchesOptionalPolicy(
          candidate,
          c.env.NETWORK_OWNED_INGRESS_POLICY,
        ) &&
        scanReq.sources.every((source) =>
          hasScopeForProfileSource(candidate.scopes, source),
        ),
    );
    if (!credential) {
      return noStoreJson(
        JSON.stringify({ error: "source_authorization_denied" }),
        403,
      );
    }

    const scope = {
      organizationId: credential.organizationId,
      userId: credential.userId,
      side: "owner" as const,
      grantId: credential.connectionId,
    };

    try {
      const wantGmail =
        scanReq.sources.includes("gmail") &&
        (scanReq.allowedKinds.includes("interest") ||
          scanReq.allowedKinds.includes("goal"));
      const wantCalendarEvents =
        scanReq.sources.includes("google_calendar") &&
        (scanReq.allowedKinds.includes("interest") ||
          scanReq.allowedKinds.includes("goal") ||
          scanReq.allowedKinds.includes("availability_pattern")) &&
        hasCalendarFeedScope(credential.scopes);
      const wantCalendarFreeBusy =
        scanReq.sources.includes("google_calendar") &&
        scanReq.allowedKinds.includes("availability_pattern") &&
        hasCalendarFreeBusyScope(credential.scopes);

      const gmailAfterS = Math.floor(scanReq.windowStart / 1000);
      const gmailBeforeS = Math.ceil(
        Math.min(scanReq.windowEnd, checkedAt) / 1000,
      );

      // Build contiguous <=8-day FreeBusy chunks across the FULL requested
      // window (up to 31 days) so days 9+ are never misclassified as free.
      const freeBusyChunks: Array<{ start: number; end: number }> = [];
      if (wantCalendarFreeBusy) {
        for (
          let chunkStart = scanReq.windowStart;
          chunkStart < scanReq.windowEnd;
          chunkStart += MAX_FREE_BUSY_CHUNK_MS
        ) {
          freeBusyChunks.push({
            start: chunkStart,
            end: Math.min(
              scanReq.windowEnd,
              chunkStart + MAX_FREE_BUSY_CHUNK_MS,
            ),
          });
        }
      }

      const gmailQueries =
        wantGmail && gmailBeforeS > gmailAfterS
          ? buildNetworkGmailScanQueries(gmailAfterS, gmailBeforeS)
          : [];

      const [gmailBatches, calendarEventsResult, freeBusyChunkResults] =
        await Promise.all([
          Promise.all(
            gmailQueries.map((spec) =>
              fetchGmailSearch({
                ...scope,
                query: spec.query,
                maxResults: spec.maxResults,
              }),
            ),
          ),
          wantCalendarEvents
            ? fetchCalendarFeed({
                ...scope,
                calendarId: "primary",
                timeMin: new Date(scanReq.windowStart).toISOString(),
                timeMax: new Date(scanReq.windowEnd).toISOString(),
                timeZone: scanReq.timezone,
              })
            : Promise.resolve(undefined),
          Promise.all(
            freeBusyChunks.map((chunk) =>
              fetchCalendarFreeBusy({
                ...scope,
                calendarId: "primary",
                timeMin: new Date(chunk.start).toISOString(),
                timeMax: new Date(chunk.end).toISOString(),
                timeZone: scanReq.timezone,
              }),
            ),
          ),
        ]);

      const dedupedGmailMessages =
        gmailBatches.length > 0
          ? dedupeGmailMessages(
              gmailBatches.map((batch) => batch.messages),
              MAX_GMAIL_SCAN_MESSAGES,
            )
          : undefined;
      const mergedFreeBusy = wantCalendarFreeBusy
        ? freeBusyChunkResults.flatMap((chunk) => chunk.busy)
        : undefined;

      const issuedAt = nowFn();
      if (!Number.isSafeInteger(issuedAt) || issuedAt < checkedAt) {
        return noStoreJson(
          JSON.stringify({ error: "source_unavailable" }),
          503,
        );
      }

      const suggestions = extractPrivacySafeProfileSuggestions({
        connectionId: credential.connectionId,
        windowStart: scanReq.windowStart,
        windowEnd: scanReq.windowEnd,
        timezone: scanReq.timezone,
        allowedKinds: scanReq.allowedKinds,
        nowMs: issuedAt,
        gmailMessages: dedupedGmailMessages,
        calendarEvents: calendarEventsResult?.events.slice(
          0,
          MAX_CALENDAR_SCAN_EVENTS,
        ),
        calendarBusy: mergedFreeBusy,
      });

      const responsePayload = {
        version: 1 as const,
        purpose: "network-profile-learning-scan-v1" as const,
        requestSha256: await sha256Hex(rawBody),
        requestNonce: scanReq.requestNonce,
        userId: credential.userId,
        organizationId: credential.organizationId,
        personId: scanReq.personId,
        app: scanReq.app,
        chatId: personalSharedAgentId({
          userId: credential.userId,
          organizationId: credential.organizationId,
        }),
        connectionId: credential.connectionId,
        issuedAt,
        expiresAt: issuedAt + SCAN_PROOF_TTL_MS,
        proposal: {
          windowStart: scanReq.windowStart,
          windowEnd: scanReq.windowEnd,
          timezone: scanReq.timezone,
          expiresAt: issuedAt + NETWORK_COLLECTION_RETENTION_MS,
          retainOnDisconnect: scanReq.retainOnDisconnect,
          allowedKinds: scanReq.allowedKinds,
          suggestions,
        },
      };
      const body = JSON.stringify(responsePayload);
      const headers = await svcSign(secret, {
        method: "POST",
        path: PROFILE_REVIEW_SOURCE_PATH,
        id: `${verified.id}:proof`,
        body,
        nowS: Math.floor(issuedAt / 1000),
      });
      return noStoreJson(body, 200, headers);
    } catch {
      return noStoreJson(JSON.stringify({ error: "source_unavailable" }), 503);
    }
  });

  return app;
}

const app = createProfileReviewSourceApp();
export default app;
