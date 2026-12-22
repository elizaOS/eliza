/**
 * POST /api/internal/network/google/connect/disconnect
 *
 * Service-authenticated (SERVICE_TURN_SECRET HMAC) Google credential revocation
 * for The Network's 1-tap `/connect` flow (`connected-sources.ts`):
 * 1. Verifies `svcVerify(SERVICE_TURN_SECRET)` HMAC headers + bounded UTF-8 body.
 * 2. Resolves the active, verified-phone Cloud user + organization (matching
 *    `profile-review-source` and `deliver` identity binding + optional
 *    `NETWORK_OWNED_INGRESS_POLICY` enforcement).
 * 3. Delegates to `disconnectManagedGoogleConnection(...)` for `side: "owner"`
 *    with the requested `cloudConnectionId` (or `connectionId` alias), failing
 *    closed if an explicit ID does not belong to this owner.
 */

import {
  AgentGoogleConnectorError,
  disconnectManagedGoogleConnection,
} from "@elizaos/cloud-shared/lib/services/agent-google-connector";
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
  NETWORK_GOOGLE_MAX_BODY_BYTES,
  readBoundedBody,
  resolveActiveNetworkGoogleOwner,
} from "../../../_google-bridge";

export const NETWORK_GOOGLE_CONNECT_DISCONNECT_PATH =
  "/api/internal/network/google/connect/disconnect";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{6,14}$/u;

interface NetworkGoogleDisconnectRequest {
  personId: string;
  phoneNumber?: string;
  userId?: string;
  organizationId?: string;
  cloudConnectionId: string | null;
}

export interface NetworkGoogleConnectDisconnectDeps {
  resolveOwner?: typeof resolveActiveNetworkGoogleOwner;
  disconnectConnection?: typeof disconnectManagedGoogleConnection;
}

function parseDisconnectRequest(
  raw: unknown,
): NetworkGoogleDisconnectRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.personId !== "string" || !UUID.test(v.personId)) return null;
  if (v.side !== undefined && v.side !== "owner") return null;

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

  const rawCloudId = v.cloudConnectionId;
  const rawLegacyId = v.connectionId;
  if (
    rawCloudId !== undefined &&
    rawCloudId !== null &&
    (typeof rawCloudId !== "string" || !UUID.test(rawCloudId))
  ) {
    return null;
  }
  if (
    rawLegacyId !== undefined &&
    rawLegacyId !== null &&
    (typeof rawLegacyId !== "string" || !UUID.test(rawLegacyId))
  ) {
    return null;
  }
  if (
    typeof rawCloudId === "string" &&
    typeof rawLegacyId === "string" &&
    rawCloudId !== rawLegacyId
  ) {
    return null;
  }
  const cloudConnectionId =
    typeof rawCloudId === "string"
      ? rawCloudId
      : typeof rawLegacyId === "string"
        ? rawLegacyId
        : null;

  return {
    personId: v.personId,
    phoneNumber,
    userId,
    organizationId,
    cloudConnectionId,
  };
}

export function createNetworkGoogleConnectDisconnectApp(
  deps: NetworkGoogleConnectDisconnectDeps = {},
) {
  const resolveOwner = deps.resolveOwner ?? resolveActiveNetworkGoogleOwner;
  const disconnectConnection =
    deps.disconnectConnection ?? disconnectManagedGoogleConnection;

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

    const req = parseDisconnectRequest(parsedJson);
    if (!req) {
      return c.json({ ok: false, error: "invalid_request" }, 400);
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

    try {
      await disconnectConnection({
        organizationId: owner.organizationId,
        userId: owner.userId,
        side: "owner",
        connectionId: req.cloudConnectionId,
      });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof AgentGoogleConnectorError) {
        const status =
          error.status === 400 || error.status === 403 || error.status === 404
            ? error.status
            : 503;
        return c.json({ ok: false, error: error.message }, status);
      }
      return c.json({ ok: false, error: "google_disconnect_unavailable" }, 503);
    }
  });

  return app;
}

export default createNetworkGoogleConnectDisconnectApp();
