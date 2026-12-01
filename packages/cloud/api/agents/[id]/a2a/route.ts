import {
  admitReadonlyInference,
  type PublicInferenceAgent,
  type ReadonlyInferenceAccess,
  readonlyTokenCost,
} from "@elizaos/cloud-shared/lib/services/readonly-inference";
import { settleOffResponsePath } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
/**
 * /api/agents/:id/a2a — Per-agent A2A endpoint.
 *
 * GET → returns the A2A Agent Card (cached 1h).
 * POST → JSON-RPC dispatch (`chat`, `getAgentInfo`). Bills the caller's org
 * the base inference cost. Creator markup is retired (#22961), so a stored
 * `monetization_enabled` row neither adds a surcharge nor accrues earnings.
 *
 * Per the realtime audit: A2A is JSON-RPC sync, not streaming — chat collects
 * the full text before responding rather than streaming back.
 */

import { UntrustedA2AChatMessagesSchema } from "@elizaos/cloud-shared/lib/api/a2a/chat-messages";
import {
  A2AJsonRpcRequestSchema,
  type JsonRpcId,
  jsonRpcIdFromUnknown,
} from "@elizaos/cloud-shared/lib/api/a2a/request-validation";
import {
  ApiError,
  safeUnknownErrorMessage,
} from "@elizaos/cloud-shared/lib/api/cloud-worker-errors";
import {
  CORS_ALLOW_HEADERS,
  CORS_ALLOW_METHODS,
} from "@elizaos/cloud-shared/lib/cors-constants";
import { getCloudDeployment } from "@elizaos/cloud-shared/lib/deployment/cloud-deployment";
import {
  RateLimitPresets,
  rateLimit,
} from "@elizaos/cloud-shared/lib/middleware/rate-limit-hono-cloudflare";
import {
  bufferedRequestEstimate,
  estimateTokens,
  getProviderFromModel,
} from "@elizaos/cloud-shared/lib/pricing";
import {
  type AnthropicCotEnv,
  mergeAnthropicCotProviderOptions,
  parseThinkingBudgetFromCharacterSettings,
  resolveAnthropicThinkingBudgetTokens,
} from "@elizaos/cloud-shared/lib/providers/anthropic-thinking";
import {
  fundedProviderRouting,
  getLanguageModel,
  resolveAiProviderSource,
} from "@elizaos/cloud-shared/lib/providers/language-model";
import {
  charactersService,
  type UserCharacter,
} from "@elizaos/cloud-shared/lib/services/characters";
import { InsufficientCreditsError } from "@elizaos/cloud-shared/lib/services/credits";
import { deferredCredentialAdmissionGuard } from "@elizaos/cloud-shared/lib/services/deferred-credential-admission-guard";
import { isKnownUnacceptedProviderError } from "@elizaos/cloud-shared/lib/services/inference-provider-outcome";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import type {
  AppContext,
  AppEnv,
} from "@elizaos/cloud-shared/types/cloud-worker-env";
import { assertModelOutputComplete } from "@elizaos/core";
import { streamText } from "ai";
import { Hono } from "hono";
import { z } from "zod";
import {
  asGenerativeCacheApiError,
  requireGenerativeRouteCaller,
  resolveInferenceCredentialAdmissionDenial,
  serveGenerativeInference,
} from "../../../src/lib/generative-route-auth";

const A2A_BILLING_OUTPUT_ESTIMATE_TOKENS = 500;

const ProviderUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  raw: z.unknown().optional(),
});

const A2AChatParamsSchema = z.object({
  model: z.string().trim().min(1).default("gpt-5-mini"),
  // The public caller is an input principal, never a policy author. This shared
  // DTO is also consumed by the platform A2A chat-completion skill, preventing
  // either production ingress from accepting unsigned `system` policy.
  messages: UntrustedA2AChatMessagesSchema,
});

export function generateAgentCard(character: UserCharacter, baseUrl: string) {
  const bioText = Array.isArray(character.bio)
    ? character.bio.join("\n")
    : character.bio;
  return {
    name: character.name,
    description: bioText,
    image: character.avatar_url || `${baseUrl}/default-avatar.png`,
    version: "1.0.0",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    authentication: {
      schemes: [
        {
          scheme: "bearer",
          description: "API Key authentication via Authorization header",
        },
      ],
    },
    skills: [
      {
        id: "chat",
        name: "Chat",
        description: `Chat with ${character.name}`,
        pricing: {
          type: "token-based" as const,
          inputCostPer1k: 0.005,
          outputCostPer1k: 0.015,
        },
      },
    ],
    pricing: {
      currency: "USD",
      paymentMethods: ["api_key_credits"],
      minimumPayment: 0.001,
    },
    // SECURITY: this card is served UNAUTHENTICATED (public /api/agents prefix)
    // with CORS *. Do NOT expose the creator's internal user_id/organization_id
    // here (deanonymization/correlation of which org owns which agents). The MCP
    // card omits these too — keep parity.
  };
}

const app = new Hono<AppEnv>();

function a2aAuthError(c: AppContext, error: unknown, id: JsonRpcId | null) {
  const boundaryError =
    asGenerativeCacheApiError(error, {
      route: "agent_a2a",
      traceId: c.get("traceId") ?? c.get("requestId"),
    }) ?? error;
  if (!(boundaryError instanceof ApiError)) throw boundaryError;
  if (boundaryError.status === 429) {
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32005, message: "Rate limit exceeded" },
        id,
      },
      429,
    );
  }
  if (boundaryError.status === 503) {
    return c.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32004,
          message: "Authorization is unavailable; retry shortly",
        },
        id,
      },
      503,
      { "Retry-After": "1" },
    );
  }
  if (boundaryError.status !== 401 && boundaryError.status !== 403) {
    throw boundaryError;
  }
  const reason =
    typeof boundaryError.details?.reason === "string"
      ? boundaryError.details.reason
      : undefined;
  return c.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32002,
        message: boundaryError.message,
        ...(reason ? { data: { reason } } : {}),
      },
      id,
    },
    boundaryError.status,
  );
}

function getAnthropicCotEnv(env: AppEnv["Bindings"]): AnthropicCotEnv {
  return {
    ANTHROPIC_COT_BUDGET:
      typeof env.ANTHROPIC_COT_BUDGET === "string"
        ? env.ANTHROPIC_COT_BUDGET
        : undefined,
    ANTHROPIC_COT_BUDGET_MAX:
      typeof env.ANTHROPIC_COT_BUDGET_MAX === "string"
        ? env.ANTHROPIC_COT_BUDGET_MAX
        : undefined,
  };
}

app.get("/", rateLimit(RateLimitPresets.STANDARD), async (c) => {
  const id = c.req.param("id");
  if (!id) return c.json({ error: "Missing id" }, 400);

  const character = await charactersService.getById(id);
  if (!character) return c.json({ error: "Agent not found" }, 404);
  if (!character.is_public)
    return c.json({ error: "Agent is not public" }, 403);
  if (!character.a2a_enabled) {
    return c.json({ error: "A2A not enabled for this agent" }, 403);
  }

  const baseUrl = c.env.NEXT_PUBLIC_APP_URL || getCloudDeployment().appOrigin;
  const agentCard = generateAgentCard(character, baseUrl);

  return c.json(agentCard, 200, {
    "Cache-Control": "public, max-age=3600",
    "Access-Control-Allow-Origin": "*",
  });
});

app.post("/", (c) =>
  serveGenerativeInference(c, async (c, executionCtx) => {
    const id = c.req.param("id");
    try {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        // error-policy:J1 the JSON-RPC transport boundary distinguishes invalid
        // JSON syntax from a syntactically valid but malformed request envelope.
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error" },
            id: null,
          },
          400,
        );
      }
      const validation = A2AJsonRpcRequestSchema.safeParse(body);
      if (!validation.success) {
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32600, message: "Invalid Request" },
            id: jsonRpcIdFromUnknown(body),
          },
          400,
        );
      }

      const { method, params, id: rpcId } = validation.data;
      const isChat = method === "chat";
      const chatArgs = isChat
        ? A2AChatParamsSchema.safeParse(params)
        : undefined;
      const requestedModel = chatArgs?.success
        ? chatArgs.data.model
        : "gpt-5-mini";
      const caller = await requireGenerativeRouteCaller(c, {
        compatibility: "hono",
        agentChat:
          isChat && id
            ? {
                service: "chat",
                input: "text",
                agent: { id, protocol: "a2a" },
                requestedModel,
                priceModel: requestedModel,
                provider: getProviderFromModel(requestedModel),
                billingSource:
                  resolveAiProviderSource(requestedModel) ?? "gateway",
              }
            : undefined,
        rateLimitEndpoint: "standard",
        deferStrongCredentialCheck: true,
      });
      await using credentialGuard = deferredCredentialAdmissionGuard({
        organizationId: () => caller.user.organization_id,
        credential: () => caller.credential,
      });
      if (!id) return c.json({ error: "Missing id" }, 400);

      const projected = caller.access?.agent;
      const character = projected
        ? projected.kind === "public"
          ? projected
          : null
        : await charactersService.getById(id);
      if (!character && projected?.kind !== "private") {
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Agent not found" },
            id: null,
          },
          404,
        );
      }
      if (
        !character ||
        ("is_public" in character &&
          (!character.is_public || !character.a2a_enabled))
      ) {
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Agent not accessible" },
            id: null,
          },
          403,
        );
      }

      if (method === "chat") {
        // Keep the handler inside the using scope so admission consumes the
        // deferred proof before its terminal-path disposal check can run.
        return await handleChat(c, character, params ?? {}, rpcId, {
          id: caller.user.id,
          organization_id: caller.user.organization_id,
          apiKeyId: caller.apiKeyId,
          access: caller.access,
          executionCtx,
        });
      }

      if (method === "getAgentInfo") {
        return c.json({
          jsonrpc: "2.0",
          result: {
            name: character.name,
            bio: character.bio,
            category: "category" in character ? character.category : undefined,
            tags: "tags" in character ? character.tags : undefined,
            // Creator markup is retired (#22961); report what chat bills.
            monetizationEnabled: false,
            markupPercentage: "0",
          },
          id: rpcId,
        });
      }

      return c.json(
        {
          jsonrpc: "2.0",
          error: { code: -32601, message: "Method not found" },
          id: rpcId,
        },
        400,
      );
    } catch (error) {
      return a2aAuthError(c, error, null);
    }
  }),
);

async function handleChat(
  c: AppContext,
  character: Pick<
    PublicInferenceAgent,
    "id" | "name" | "user_id" | "bio" | "system"
  > & { settings: Record<string, unknown> },
  params: Record<string, unknown>,
  rpcId: JsonRpcId,
  authUser: {
    id: string;
    organization_id: string;
    apiKeyId: string | null;
    access?: ReadonlyInferenceAccess;
    executionCtx?: { waitUntil(promise: Promise<unknown>): void };
  },
): Promise<Response> {
  const parsedParams = A2AChatParamsSchema.safeParse(params);
  if (!parsedParams.success) {
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32602, message: "valid messages are required" },
        id: rpcId,
      },
      400,
    );
  }
  const { model, messages } = parsedParams.data;

  const bioText = Array.isArray(character.bio)
    ? character.bio.join("\n")
    : character.bio;
  const systemPrompt =
    character.system || `You are ${character.name}. ${bioText}`;

  const fullMessages = [
    { role: "system" as const, content: systemPrompt },
    ...messages,
  ];

  const provider = getProviderFromModel(model);
  const agentThinkingBudget = parseThinkingBudgetFromCharacterSettings(
    character.settings,
  );
  const envForThinking = getAnthropicCotEnv(c.env);
  const effectiveThinkingBudget = resolveAnthropicThinkingBudgetTokens(
    model,
    envForThinking,
    agentThinkingBudget,
  );
  const estimatedOutputTokens =
    A2A_BILLING_OUTPUT_ESTIMATE_TOKENS + (effectiveThinkingBudget ?? 0);
  const access = authUser.access;
  if (!access)
    throw new ApiError(
      503,
      "service_unavailable",
      "Agent inference is warming.",
    );
  const baseCost = bufferedRequestEstimate(
    readonlyTokenCost(
      access,
      estimateTokens(fullMessages.map((message) => message.content).join(" ")),
      estimatedOutputTokens,
    ),
  );

  const requestId = `agent-a2a:${character.id}:${crypto.randomUUID()}`;
  let admission: ReturnType<typeof admitReadonlyInference>;
  try {
    admission = admitReadonlyInference(access, {
      context: {
        organizationId: authUser.organization_id,
        userId: authUser.id,
        apiKeyId: authUser.apiKeyId,
        model,
        provider,
        billingSource: resolveAiProviderSource(model) ?? "gateway",
        requestId,
        description: `Agent: ${character.name} (${model})`,
      },
      apiKeyId: authUser.apiKeyId,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      flatCost: {
        baseTotalCost: baseCost,
        platformMarkup: 0,
        totalCost: baseCost,
      },
      executionCtx: authUser.executionCtx,
      atomicProviderBoundary: Boolean(authUser.executionCtx),
    });
  } catch (error) {
    // error-policy:J1 the route boundary translates the expected credit
    // refusal and lets unexpected reservation failures reach the owner path.
    const denial = resolveInferenceCredentialAdmissionDenial(error, {
      route: "agent_a2a",
      traceId: c.get("traceId") ?? c.get("requestId"),
    });
    if (denial) {
      return c.json(
        {
          jsonrpc: "2.0",
          error: {
            code: -32002,
            message: denial.message,
            data: { reason: denial.reason },
          },
          id: rpcId,
        },
        denial.status,
      );
    }
    if (error instanceof InsufficientCreditsError) {
      return c.json({
        jsonrpc: "2.0",
        error: {
          code: -32003,
          message: `Insufficient credits. Required: $${error.required.toFixed(4)}`,
        },
        id: rpcId,
      });
    }
    throw error;
  }

  let providerDispatchStarted = false;
  // The provider error of a failed stream; the thrown error is a generic
  // "No output generated" that does not carry the provider status.
  let streamError: unknown;
  try {
    await admission.markProviderDispatched?.();
    providerDispatchStarted = true;
    const result = await streamText({
      maxOutputTokens: estimatedOutputTokens,
      maxRetries: 0,
      model: getLanguageModel(
        model,
        access.pooledCredential,
        undefined,
        fundedProviderRouting(admission.reservation?.routerTerms),
      ),
      onError: ({ error }) => {
        streamError = error;
      },
      messages: fullMessages,
      ...mergeAnthropicCotProviderOptions(
        model,
        envForThinking,
        effectiveThinkingBudget ?? undefined,
      ),
    });

    let fullText = "";
    for await (const delta of result.textStream) {
      fullText += delta;
    }
    assertModelOutputComplete({
      finishReason: await result.finishReason,
      provider,
      model,
    });

    const usage = ProviderUsageSchema.parse(await result.usage);
    const actualBaseCost = readonlyTokenCost(
      access,
      usage.inputTokens,
      usage.outputTokens,
    );
    const settlementTask = async () => {
      try {
        admission.reservation?.recordSupplierUsage?.(usage.raw);
        const reconciliation = await admission.settle(actualBaseCost);
        if (reconciliation?.adjustmentType === "uncollected_overage") {
          logger.error("[Agent A2A] Final usage overage was not collected", {
            agentId: character.id,
            ownerId: character.user_id,
            consumerOrgId: authUser.organization_id,
            reserved: reconciliation.reservedAmount,
            actual: reconciliation.actualCost,
          });
        }
      } catch (settlementError) {
        // error-policy:J7 the response is already complete; durable admission
        // recovery retains the lease while operators receive the accounting error.
        logger.error("[Agent A2A] Deferred settlement failed", {
          agentId: character.id,
          error:
            settlementError instanceof Error
              ? settlementError.message
              : String(settlementError),
        });
      }
    };
    await settleOffResponsePath(authUser.executionCtx, settlementTask);

    return c.json({
      jsonrpc: "2.0",
      result: {
        content: fullText,
        model,
        usage: {
          prompt_tokens: usage.inputTokens,
          completion_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens,
        },
        cost: {
          base: actualBaseCost,
          markup: 0,
          total: actualBaseCost,
        },
      },
      id: rpcId,
    });
  } catch (error) {
    // error-policy:J1 the JSON-RPC boundary conservatively settles dispatches
    // with unknown usage, while failures before provider dispatch are safe to
    // refund in full.
    // A clear provider rejection means no inference was accepted.
    const terminal =
      providerDispatchStarted &&
      !isKnownUnacceptedProviderError(streamError ?? error)
        ? admission.settleUnknown()
        : admission.settle(0);
    if (authUser.executionCtx) authUser.executionCtx.waitUntil(terminal);
    else await terminal;
    if (error instanceof InsufficientCreditsError) {
      return c.json(
        {
          jsonrpc: "2.0",
          error: {
            code: -32003,
            message: `Insufficient credits. Required: $${error.required.toFixed(4)}`,
          },
          id: rpcId,
        },
        402,
      );
    }
    if (asGenerativeCacheApiError(error)) {
      return a2aAuthError(c, error, rpcId);
    }
    logger.error("[Agent A2A] Error generating response", {
      error: error instanceof Error ? error.message : "Unknown error",
      agentId: character.id,
      phase: providerDispatchStarted ? "provider" : "provider_dispatch",
      cause:
        error instanceof Error && error.cause instanceof Error
          ? `${error.cause.name}: ${error.cause.message}`
          : undefined,
    });
    return c.json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        // Redact infra/DB/5xx internals from the A2A caller (full error is
        // logged above); deliberate 4xx messages still pass through.
        message: safeUnknownErrorMessage(error),
      },
      id: rpcId,
    });
  }
}

app.options("/", (c) =>
  c.body(null, 204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
  }),
);

export default app;
