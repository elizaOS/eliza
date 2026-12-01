import { getPresentedMobileApiKeySecret } from "@elizaos/cloud-shared/lib/auth/mobile-api-key";
import { inferenceSessionExpiresAt } from "@elizaos/cloud-shared/lib/services/readonly-inference";
/** Handles flag-gated v1 Cloud realtime voice-session mint traffic. */

import { agentSandboxesRepository } from "@elizaos/cloud-shared/db/repositories/agent-sandboxes";
import { userCharactersRepository } from "@elizaos/cloud-shared/db/repositories/characters";
import { conversationsRepository } from "@elizaos/cloud-shared/db/repositories/conversations";
import { findActivePersonalDedicatedTarget } from "@elizaos/cloud-shared/lib/services/agent-tier-upgrade-target";
import {
  isPersonalSharedAgentId,
  personalSharedAgentId,
} from "@elizaos/cloud-shared/lib/services/shared-runtime/personal-shared-agent";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import {
  isVoiceRealtimeWsEnabled,
  type VoiceRealtimeEnv,
} from "@elizaos/cloud-shared/lib/voice-session/config";
import { consumeConsentNonce } from "@elizaos/cloud-shared/lib/voice-session/consent-nonce";
import {
  claimVoiceSessionToken,
  isVoiceSessionJwtConfigured,
  mintVoiceSessionToken,
  recordVoiceSessionJti,
  VoiceSessionTokenError,
} from "@elizaos/cloud-shared/lib/voice-session/jwt";
import type {
  AppContext,
  AppEnv,
} from "@elizaos/cloud-shared/types/cloud-worker-env";
import { Hono } from "hono";
import { z } from "zod";
import { requireGenerativeRouteCaller } from "../../../src/lib/generative-route-auth";

/**
 * POST /api/v1/voice/session — mint a scoped voice-session token (contract §7.1).
 *
 * Auth: the EXISTING Eliza bearer/API-key session. The mint response NEVER
 * contains a provider key (Cartesia) — the token only authorizes one
 * WS connection scoped to a single org+agent+conversation, and the server holds
 * the provider keys.
 *
 * Preconditions enforced server-side:
 *   - the realtime WS flag is ON (else 404, client falls back to batch);
 *   - JWT signing is configured;
 *   - a valid, unconsumed consent nonce is presented (SEC-21) — consent is a
 *     server-enforced precondition of mint, never a client promise.
 */

const Uuid = z.string().uuid();
const VoiceConversationId = z
  .string()
  .max(128)
  .refine(
    (value) => Uuid.safeParse(value).success || isPersonalSharedAgentId(value),
  );

const MintBody = z.object({
  // Agent rows are UUID-keyed, so malformed input stops before repository I/O.
  agentId: z.string().uuid(),
  // UUIDs retain the general cloud-conversation path. The only non-UUID shape
  // admitted is the reserved personal namespace, which is account-derived and
  // cutover-target-bound below before any token is minted.
  conversationId: VoiceConversationId,
  transport: z.literal("websocket").optional(),
  /** Server-enforced consent nonce (SEC-21). Required to mint. */
  consentNonce: z.string().min(1),
});

const app = new Hono<AppEnv>();

function wsUrlFor(c: AppContext, sessionId: string): string {
  const url = new URL(c.req.url);
  const scheme = url.protocol === "http:" ? "ws:" : "wss:";
  return `${scheme}//${url.host}/api/v1/voice/session/ws?sessionId=${encodeURIComponent(sessionId)}`;
}

app.post("/", async (c) => {
  const env = c.env as unknown as VoiceRealtimeEnv;
  if (!isVoiceRealtimeWsEnabled(env)) {
    // Feature-absent: the client falls back to the existing batch path.
    return c.json({ error: "voice realtime session not enabled" }, 404);
  }
  if (!isVoiceSessionJwtConfigured()) {
    return c.json({ error: "voice session signing not configured" }, 503);
  }

  // The signed <=120s bootstrap token is the WebSocket's standing proof. Mint
  // it only from the one combined identity/admission decision so provider
  // start never joins a stale token to a second auth/cache read.
  const caller = await requireGenerativeRouteCaller(c, {
    rateLimitEndpoint: "standard",
    includeVerifiedCredential: true,
  });
  const auth = caller.user;

  let body: z.infer<typeof MintBody>;
  try {
    body = MintBody.parse(await c.req.json());
  } catch {
    // error-policy:J3 untrusted-input sanitizing — malformed JSON/schema in the
    // mint body becomes an explicit 400, never a defaulted request.
    return c.json({ error: "invalid mint request body" }, 400);
  }

  // Tenancy: the caller must OWN the agent and (if supplied) the conversation.
  // The WS leg calls the LLM SSE with a SERVER-held credential and forwards
  // these client-supplied IDs, so downstream cannot re-derive the user's auth;
  // ownership MUST be enforced here before signing them into the token. Both
  // user_characters and conversations are USER-owned (not just org-owned), so a
  // same-org peer who learns another user's IDs must still be refused.
  // The managed-cloud UI persists the selected agent_sandboxes UUID, while
  // older callers submit the character UUID. A dedicated sandbox does not need
  // a linked character, so direct sandbox IDs authorize against the sandbox
  // owner itself. The legacy character path still resolves both records.
  let sandboxAgent = await agentSandboxesRepository.findById(body.agentId);
  if (sandboxAgent) {
    if (
      sandboxAgent.organization_id !== auth.organization_id ||
      sandboxAgent.user_id !== auth.id
    ) {
      return c.json({ error: "agent not found", code: "agent_not_found" }, 404);
    }
  } else {
    const agent = await userCharactersRepository.findByIdInOrganization(
      body.agentId,
      auth.organization_id,
    );
    if (!agent || agent.user_id !== auth.id) {
      return c.json({ error: "agent not found", code: "agent_not_found" }, 404);
    }
    sandboxAgent = await agentSandboxesRepository.findLatestByCharacterId(
      agent.id,
    );
    if (
      !sandboxAgent ||
      sandboxAgent.character_id !== agent.id ||
      sandboxAgent.organization_id !== auth.organization_id ||
      sandboxAgent.user_id !== auth.id
    ) {
      return c.json(
        { error: "agent runtime not found", code: "agent_not_found" },
        404,
      );
    }
  }

  if (isPersonalSharedAgentId(body.conversationId)) {
    // The rowless personal conversation survives Shared -> Dedicated cutover
    // under its stable `personal:*` id. It has no cloud `conversations` row to
    // authorize, so derive the only valid id from the authenticated account and
    // bind it to the server-authoritative cutover target. This permits the
    // canonical imported thread without accepting arbitrary string ids or an
    // owned-but-inactive sandbox that would fork the personal history.
    const canonicalPersonalId = personalSharedAgentId({
      userId: auth.id,
      organizationId: auth.organization_id,
    });
    const activePersonalTarget =
      body.conversationId === canonicalPersonalId
        ? await findActivePersonalDedicatedTarget(
            auth.organization_id,
            auth.id,
            canonicalPersonalId,
          )
        : null;
    if (
      !activePersonalTarget ||
      activePersonalTarget.id !== sandboxAgent.id ||
      activePersonalTarget.user_id !== auth.id
    ) {
      return c.json(
        { error: "conversation not found", code: "conversation_not_found" },
        404,
      );
    }
  } else {
    // A supplied UUID conversation that exists must belong to the caller (org
    // AND user). A not-yet-existent UUID is allowed (a session may open one).
    const conversation = await conversationsRepository.findById(
      body.conversationId,
    );
    if (
      conversation &&
      (conversation.organization_id !== auth.organization_id ||
        conversation.user_id !== auth.id)
    ) {
      return c.json(
        { error: "conversation not found", code: "conversation_not_found" },
        404,
      );
    }
  }

  // SEC-21: consent is a server-enforced mint precondition. A missing store, a
  // missing/expired/replayed nonce all refuse the mint — we never fabricate it.
  const consented = await consumeConsentNonce(auth.id, body.consentNonce);
  if (!consented) {
    return c.json({ error: "consent required", code: "consent_required" }, 403);
  }

  const sessionId = crypto.randomUUID();
  try {
    const minted = await mintVoiceSessionToken({
      sessionId,
      organizationId: auth.organization_id,
      userId: auth.id,
      agentId: sandboxAgent.id,
      conversationId: body.conversationId,
    });

    const owner = c.env.HOSTED_VOICE_CONNECTIONS;
    if (!owner || !caller.credential)
      return c.json({ error: "voice session control unavailable" }, 503);
    const credentialEnd =
      caller.credential.kind === "api_key"
        ? (caller.credential.expiresAt ?? Number.MAX_SAFE_INTEGER)
        : inferenceSessionExpiresAt(c.req.raw);
    if (!credentialEnd || credentialEnd <= Date.now())
      return c.json({ error: "credential expired" }, 401);
    if (!(await claimVoiceSessionToken(minted.jti, minted.expSeconds)))
      return c.json({ error: "voice session was already claimed" }, 409);
    const assigned = await owner
      .getByName(sessionId)
      .fetch("https://voice.internal/issue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          jti: minted.jti,
          expiresAt: Math.min(credentialEnd, minted.expSeconds * 1000),
          caller,
          mobileCredential: !!getPresentedMobileApiKeySecret(c.req.raw),
          agentId: sandboxAgent.id,
          conversationId: body.conversationId,
        }),
      });
    if (!assigned.ok) {
      if (assigned.status === 402)
        return c.json({ error: "insufficient voice funding" }, 402);
      if (assigned.status === 403)
        return c.json({ error: "voice access denied" }, 403);
      if (assigned.status === 429)
        return c.json({ error: "voice quota exhausted" }, 429);
      return c.json({ error: "voice session control unavailable" }, 503);
    }
    // Persist sessionId->jti so a revoke landing on ANY worker can durably
    // revoke by jti even if the live socket lives on a different isolate (SEC-6
    // cross-worker). Best-effort: revoke also severs same-worker directly.
    await recordVoiceSessionJti({
      organizationId: auth.organization_id,
      userId: auth.id,
      sessionId,
      jti: minted.jti,
      expSeconds: minted.expSeconds,
    });

    return c.json({
      sessionId,
      wsUrl: wsUrlFor(c, sessionId),
      token: minted.token,
      expiresAt: minted.expiresAt,
      // Phase 1 ships pcm16 only. Opus is a documented Phase-4 seam and is NOT
      // advertised until the transcode is wired, so a client can never select a
      // codec the session would mishandle.
      uplink: { codecs: ["pcm16"] },
      downlink: { codecs: ["pcm16"] },
      iceServers: null,
    });
  } catch (error) {
    // error-policy:J1 boundary translation — the route is the HTTP boundary;
    // mint/persist failures become structured 4xx/5xx JSON, logged for ops.
    if (error instanceof VoiceSessionTokenError) {
      const status = error.code === "not_configured" ? 503 : 400;
      return c.json({ error: error.message, code: error.code }, status);
    }
    logger.error("[voice-session] mint failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return c.json({ error: "failed to mint voice session" }, 500);
  }
});

export default app;
