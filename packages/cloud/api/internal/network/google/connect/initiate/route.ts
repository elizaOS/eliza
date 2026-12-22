/**
 * POST /api/internal/network/google/connect/initiate
 *
 * Service-authenticated (SERVICE_TURN_SECRET HMAC) Google OAuth initiation for
 * The Network's 1-tap `/connect` flow (`connected-sources.ts`):
 * 1. Verifies `svcVerify(SERVICE_TURN_SECRET)` HMAC headers + bounded UTF-8 body.
 * 2. Resolves the active, verified-phone Cloud user + organization (matching
 *    `profile-review-source` and `deliver` identity binding + optional
 *    `NETWORK_OWNED_INGRESS_POLICY` enforcement).
 * 3. Validates requested read-only Google capabilities/scopes strictly against
 *    `OAUTH_PROVIDERS.google.allowedScopes` and validates `redirectUrl`.
 * 4. Delegates to `initiateManagedGoogleConnection(...)` and returns
 *    `{ ok: true, authUrl, url, connectionId, state }`.
 */

import {
  AgentGoogleConnectorError,
  initiateManagedGoogleConnection,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
import {
  OAuthError,
  OAuthErrorCode,
} from "@elizaos/cloud-shared/lib/services/oauth";
import {
  networkAccountMatchesPolicy,
  networkPolicyAllowsPhone,
  parseNetworkAdmissionPolicy,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/network-shared-admission";
import { personalSharedAgentId } from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-identity";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { svcVerify } from "@elizaos/plugin-network/svc-auth";
import { Hono } from "hono";
import {
  isAllowedNetworkGoogleRedirectUrl,
  listActiveGoogleOwnerCredentials,
  NETWORK_GOOGLE_MAX_BODY_BYTES,
  type NetworkGoogleConnectCapability,
  readBoundedBody,
  resolveActiveNetworkGoogleOwner,
  resolveNetworkGoogleConnectScopes,
} from "../../../_google-bridge";

export const NETWORK_GOOGLE_CONNECT_INITIATE_PATH =
  "/api/internal/network/google/connect/initiate";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{6,14}$/u;
const ACCEPTED_APPS = new Set([
  "ntwrk",
  "friends",
  "slop",
  "peon",
  "friendship",
  "love",
  "career",
]);
const ACCEPTED_CAPABILITIES = new Set<NetworkGoogleConnectCapability>([
  "google.basic_identity",
  "google.calendar.read",
  "google.gmail.triage",
]);
const ACCEPTED_SYNC_MODES = new Set([
  "manual_once",
  "continuous_proposals",
  "scheduling_freebusy",
] as const);

type SyncMode = "manual_once" | "continuous_proposals" | "scheduling_freebusy";

interface NetworkGoogleInitiateRequest {
  personId: string;
  phoneNumber?: string;
  userId?: string;
  organizationId?: string;
  app?: string;
  redirectUrl?: string;
  capabilities?: NetworkGoogleConnectCapability[];
  scopes?: string[];
  syncMode?: SyncMode;
  purpose?: "personal_google_context_v1";
}

export interface NetworkGoogleConnectInitiateDeps {
  resolveOwner?: typeof resolveActiveNetworkGoogleOwner;
  listCredentials?: typeof listActiveGoogleOwnerCredentials;
  initiateConnection?: typeof initiateManagedGoogleConnection;
}

function parseInitiateRequest(
  raw: unknown,
): NetworkGoogleInitiateRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.personId !== "string" || !UUID.test(v.personId)) return null;

  if (v.side !== undefined && v.side !== "owner") return null;
  if (v.purpose !== undefined && v.purpose !== "personal_google_context_v1") {
    return null;
  }
  if (v.app !== undefined) {
    if (typeof v.app !== "string" || !ACCEPTED_APPS.has(v.app)) return null;
  }

  let phoneNumber: string | undefined;
  const rawPhone = v.phoneNumber ?? v.e164;
  if (rawPhone !== undefined) {
    if (typeof rawPhone !== "string" || !E164.test(rawPhone)) return null;
    if (
      v.phoneNumber !== undefined &&
      v.e164 !== undefined &&
      v.phoneNumber !== v.e164
    ) {
      return null;
    }
    phoneNumber = rawPhone;
  }

  let userId: string | undefined;
  let organizationId: string | undefined;
  if (v.userId !== undefined || v.organizationId !== undefined) {
    if (
      typeof v.userId !== "string" ||
      !UUID.test(v.userId) ||
      typeof v.organizationId !== "string" ||
      !UUID.test(v.organizationId)
    ) {
      return null;
    }
    userId = v.userId;
    organizationId = v.organizationId;
  }

  if (!phoneNumber && (!userId || !organizationId)) {
    return null;
  }

  let redirectUrl: string | undefined;
  if (v.redirectUrl !== undefined) {
    if (typeof v.redirectUrl !== "string" || !v.redirectUrl.trim()) return null;
    redirectUrl = v.redirectUrl.trim();
  }

  let capabilities: NetworkGoogleConnectCapability[] | undefined;
  if (v.capabilities !== undefined) {
    if (!Array.isArray(v.capabilities) || v.capabilities.length > 8) {
      return null;
    }
    capabilities = [];
    for (const entry of v.capabilities) {
      if (
        typeof entry !== "string" ||
        !ACCEPTED_CAPABILITIES.has(entry as NetworkGoogleConnectCapability)
      ) {
        return null;
      }
      capabilities.push(entry as NetworkGoogleConnectCapability);
    }
  }

  let scopes: string[] | undefined;
  if (v.scopes !== undefined) {
    if (
      !Array.isArray(v.scopes) ||
      v.scopes.length === 0 ||
      v.scopes.length > 12
    ) {
      return null;
    }
    scopes = [];
    for (const entry of v.scopes) {
      if (typeof entry !== "string" || !entry.trim()) return null;
      scopes.push(entry.trim());
    }
  }

  let syncMode: SyncMode | undefined;
  if (v.syncMode !== undefined) {
    if (
      typeof v.syncMode !== "string" ||
      !ACCEPTED_SYNC_MODES.has(v.syncMode as SyncMode)
    ) {
      return null;
    }
    syncMode = v.syncMode as SyncMode;
  }

  return {
    personId: v.personId,
    phoneNumber,
    userId,
    organizationId,
    app: typeof v.app === "string" ? v.app : undefined,
    redirectUrl,
    capabilities,
    scopes,
    syncMode,
    purpose: v.purpose === "personal_google_context_v1" ? v.purpose : undefined,
  };
}

function extractOAuthState(
  authUrl: string,
  explicitState?: string,
): string | null {
  if (typeof explicitState === "string" && explicitState.trim()) {
    return explicitState.trim();
  }
  try {
    const parsed = new URL(authUrl);
    const param = parsed.searchParams.get("state");
    return param?.trim() ? param.trim() : null;
  } catch {
    return null;
  }
}

export function createNetworkGoogleConnectInitiateApp(
  deps: NetworkGoogleConnectInitiateDeps = {},
) {
  const resolveOwner = deps.resolveOwner ?? resolveActiveNetworkGoogleOwner;
  const listCredentials =
    deps.listCredentials ?? listActiveGoogleOwnerCredentials;
  const initiateConnection =
    deps.initiateConnection ?? initiateManagedGoogleConnection;

  const app = new Hono<AppEnv>();

  app.post("/", async (c) => {
    const env = c.env as unknown as Record<string, unknown>;
    const secret =
      typeof env.SERVICE_TURN_SECRET === "string"
        ? env.SERVICE_TURN_SECRET
        : undefined;

    const rawBody = await readBoundedBody(
      c.req.raw,
      NETWORK_GOOGLE_MAX_BODY_BYTES,
    );
    if (rawBody === "too_large") {
      return c.json({ ok: false, error: "payload_too_large" }, 413);
    }
    if (rawBody === "invalid_utf8") {
      return c.json({ ok: false, error: "invalid_utf8" }, 400);
    }

    const pathname = new URL(c.req.url).pathname;
    const verified = await svcVerify(secret, {
      method: "POST",
      path: pathname,
      headers: c.req.raw.headers,
      body: rawBody,
    });
    if (!verified.ok) {
      return c.json(
        { ok: false, error: verified.reason },
        verified.reason === "no_secret" ? 503 : 401,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json({ ok: false, error: "invalid_json" }, 400);
    }

    const req = parseInitiateRequest(parsedJson);
    if (!req) {
      return c.json({ ok: false, error: "invalid_request" }, 400);
    }

    if (
      req.redirectUrl &&
      !isAllowedNetworkGoogleRedirectUrl(req.redirectUrl, env)
    ) {
      return c.json({ ok: false, error: "invalid_redirect_url" }, 400);
    }

    const resolvedScopes = resolveNetworkGoogleConnectScopes({
      capabilities: req.capabilities,
      scopes: req.scopes,
      syncMode: req.syncMode,
    });
    if (!resolvedScopes) {
      return c.json({ ok: false, error: "invalid_scope_request" }, 400);
    }

    const owner = await resolveOwner({
      phoneNumber: req.phoneNumber,
      userId: req.userId,
      organizationId: req.organizationId,
    });
    if (!owner) {
      return c.json({ ok: false, error: "owner_not_found" }, 404);
    }

    if (env.NETWORK_OWNED_INGRESS_POLICY !== undefined) {
      const policy = parseNetworkAdmissionPolicy(
        typeof env.NETWORK_OWNED_INGRESS_POLICY === "string"
          ? env.NETWORK_OWNED_INGRESS_POLICY
          : undefined,
      );
      const agentId = personalSharedAgentId({
        userId: owner.userId,
        organizationId: owner.organizationId,
      });
      if (
        !policy ||
        !networkPolicyAllowsPhone(policy, owner.phoneNumber) ||
        !networkAccountMatchesPolicy(
          {
            userId: owner.userId,
            organizationId: owner.organizationId,
            agentId,
            roomId: agentId,
          },
          policy,
        )
      ) {
        return c.json({ ok: false, error: "owner_outside_policy" }, 403);
      }
    }

    let existingConnectionId: string | null = null;
    try {
      const existing = await listCredentials({
        userId: owner.userId,
        organizationId: owner.organizationId,
        phoneNumber: owner.phoneNumber,
        limit: 1,
      });
      existingConnectionId = existing[0]?.connectionId ?? null;
    } catch {
      existingConnectionId = null;
    }

    try {
      const result = await initiateConnection({
        organizationId: owner.organizationId,
        userId: owner.userId,
        side: "owner",
        redirectUrl: req.redirectUrl,
        allowCustomRedirectUrl: Boolean(req.redirectUrl),
        capabilities: req.capabilities,
        scopes: resolvedScopes,
        personalContextPurpose: "personal_google_context_v1",
      });
      const state = extractOAuthState(
        result.authUrl,
        "state" in result && typeof result.state === "string"
          ? result.state
          : undefined,
      );
      return c.json({
        ok: true,
        authUrl: result.authUrl,
        url: result.authUrl,
        connectionId: existingConnectionId,
        state,
      });
    } catch (error) {
      if (
        error instanceof OAuthError &&
        error.code === OAuthErrorCode.INVALID_SCOPE_REQUEST
      ) {
        return c.json({ ok: false, error: "invalid_scope_request" }, 400);
      }
      if (error instanceof AgentGoogleConnectorError) {
        const status =
          error.status === 400 || error.status === 403 || error.status === 404
            ? error.status
            : 503;
        return c.json({ ok: false, error: error.message }, status);
      }
      return c.json({ ok: false, error: "google_connect_unavailable" }, 503);
    }
  });

  return app;
}

export default createNetworkGoogleConnectInitiateApp();
