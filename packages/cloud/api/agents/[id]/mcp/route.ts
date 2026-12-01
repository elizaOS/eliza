import {
  admitReadonlyInference,
  type PublicInferenceAgent,
  type ReadonlyInferenceAccess,
  readonlyTokenCost,
} from "@elizaos/cloud-shared/lib/services/readonly-inference";
import { settleOffResponsePath } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
/**
 * /api/agents/:id/mcp — Per-agent MCP (Model Context Protocol) endpoint.
 *
 * GET → MCP server metadata + tool catalog.
 * POST → JSON-RPC dispatch (`initialize`, `tools/list`, `tools/call`, `ping`).
 *
 * The `chat` tool reserves credits, resolves the configured model provider,
 * then reconciles actual usage at the base inference cost. Creator markup is
 * retired (#22961), so a stored `monetization_enabled` row neither adds a
 * surcharge nor accrues earnings. Returns plain JSON, not SSE.
 */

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
import { charactersService } from "@elizaos/cloud-shared/lib/services/characters";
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

const DEFAULT_BILLING_OUTPUT_ESTIMATE_TOKENS = 4096;

const MCPRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
});

const ProviderUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  raw: z.unknown().optional(),
});

const ToolCallParamsSchema = z.object({
  name: z.string().trim().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const ChatArgumentsSchema = z.object({
  message: z.string().trim().min(1),
  model: z.string().trim().min(1).default("gpt-5-mini"),
});

const app = new Hono<AppEnv>();

export function respondMcpResponse(
  response: Response,
  isNotification: boolean,
) {
  return isNotification ? new Response(null, { status: 202 }) : response;
}

function mcpAuthError(
  c: AppContext,
  error: unknown,
  id: string | number | null,
) {
  const boundaryError =
    asGenerativeCacheApiError(error, {
      route: "agent_mcp",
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
          message: "Authorization cache unavailable; retry shortly",
        },
        id,
      },
      503,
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
  if (!character.is_public || !character.mcp_enabled) {
    return c.json({ error: "MCP not accessible for this agent" }, 403);
  }

  const baseUrl = c.env.NEXT_PUBLIC_APP_URL || getCloudDeployment().appOrigin;
  const bioText = Array.isArray(character.bio)
    ? character.bio.join("\n")
    : character.bio;

  return c.json({
    name: character.name,
    description: bioText,
    version: "1.0.0",
    protocol: "2024-11-05",
    capabilities: { tools: {}, resources: {}, prompts: {} },
    pricing: { type: "credits", description: "Standard inference costs" },
    endpoints: {
      mcp: `${baseUrl}/api/agents/${id}/mcp`,
      a2a: `${baseUrl}/api/agents/${id}/a2a`,
    },
    tools: [
      {
        name: "chat",
        description: `Send a message to ${character.name} and get a response`,
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string", description: "The message to send" },
            model: {
              type: "string",
              description: "Model to use (default: gpt-5-mini)",
              enum: [
                "gpt-5-mini",
                "qwen-3.8-27b",
                "gemma-4-31b",
                "claude-sonnet-5",
              ],
            },
          },
          required: ["message"],
        },
      },
      {
        name: "get_info",
        description: `Get information about ${character.name}`,
        inputSchema: { type: "object", properties: {} },
      },
    ],
  });
});

app.post("/", (c) =>
  serveGenerativeInference(c, async (c, executionCtx) => {
    const id = c.req.param("id");
    let isNotification = false;
    try {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        // error-policy:J1 the JSON-RPC boundary translates malformed JSON.
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error" },
            id: null,
          },
          400,
        );
      }
      const validation = MCPRequestSchema.safeParse(body);
      if (!validation.success) {
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error" },
            id: null,
          },
          400,
        );
      }

      const { method, params, id: rpcId } = validation.data;
      const parsedChat =
        method === "tools/call"
          ? ToolCallParamsSchema.safeParse(params)
          : undefined;
      const chatArgs =
        parsedChat?.success && parsedChat.data.name === "chat"
          ? ChatArgumentsSchema.safeParse(parsedChat.data.arguments)
          : undefined;
      const isChat = parsedChat?.success && parsedChat.data.name === "chat";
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
                agent: { id, protocol: "mcp" },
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
          (!character.is_public || !character.mcp_enabled))
      ) {
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32001, message: "MCP not accessible" },
            id: null,
          },
          403,
        );
      }

      isNotification = rpcId === undefined;
      const respond = (response: Response) =>
        respondMcpResponse(response, isNotification);
      switch (method) {
        case "initialize":
          return respond(
            c.json({
              jsonrpc: "2.0",
              result: {
                protocolVersion: "2024-11-05",
                serverInfo: { name: character.name, version: "1.0.0" },
                capabilities: { tools: {} },
              },
              id: rpcId,
            }),
          );

        case "tools/list":
          return respond(
            c.json({
              jsonrpc: "2.0",
              result: {
                tools: [
                  {
                    name: "chat",
                    description: `Send a message to ${character.name}`,
                    inputSchema: {
                      type: "object",
                      properties: {
                        message: { type: "string" },
                        model: { type: "string" },
                      },
                      required: ["message"],
                    },
                  },
                  {
                    name: "get_info",
                    description: `Get information about ${character.name}`,
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
              id: rpcId,
            }),
          );

        case "tools/call":
          // The handler must settle its admission handoff before the using scope
          // checks a terminal exit, so this intentionally awaits before return.
          return respond(
            await handleToolCall(c, character, params ?? {}, rpcId ?? null, {
              id: caller.user.id,
              organization_id: caller.user.organization_id,
              apiKeyId: caller.apiKeyId,
              access: caller.access,
              executionCtx,
            }),
          );

        case "ping":
          return respond(c.json({ jsonrpc: "2.0", result: {}, id: rpcId }));

        default:
          return respond(
            c.json(
              {
                jsonrpc: "2.0",
                error: { code: -32601, message: "Method not found" },
                id: rpcId,
              },
              400,
            ),
          );
      }
    } catch (error) {
      return respondMcpResponse(mcpAuthError(c, error, null), isNotification);
    }
  }),
);

export async function handleToolCall(
  c: AppContext,
  character: Pick<
    PublicInferenceAgent,
    "id" | "name" | "user_id" | "bio" | "system"
  > & { settings: Record<string, unknown> },
  params: Record<string, unknown>,
  rpcId: string | number | null | undefined,
  authUser: {
    id: string;
    organization_id: string;
    apiKeyId?: string | null;
    access?: ReadonlyInferenceAccess;
    executionCtx?: { waitUntil(promise: Promise<unknown>): void };
  },
): Promise<Response> {
  const parsedParams = ToolCallParamsSchema.safeParse(params);
  if (!parsedParams.success) {
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32602, message: "valid tool call params are required" },
        id: rpcId,
      },
      400,
    );
  }
  const { name, arguments: args } = parsedParams.data;

  if (name === "get_info") {
    const bioText = Array.isArray(character.bio)
      ? character.bio.join("\n")
      : character.bio;
    return c.json({
      jsonrpc: "2.0",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              name: character.name,
              bio: bioText,
              // Creator markup is retired (#22961); report what chat bills.
              monetization: false,
              markup: "0",
            }),
          },
        ],
      },
      id: rpcId,
    });
  }

  if (name === "chat") {
    const parsedArguments = ChatArgumentsSchema.safeParse(args);
    if (!parsedArguments.success) {
      return c.json(
        {
          jsonrpc: "2.0",
          error: { code: -32602, message: "valid chat arguments are required" },
          id: rpcId,
        },
        400,
      );
    }
    const { message, model } = parsedArguments.data;

    const bioText = Array.isArray(character.bio)
      ? character.bio.join("\n")
      : character.bio;
    const systemPrompt =
      character.system || `You are ${character.name}. ${bioText}`;
    const messages = [
      { role: "system" as const, content: systemPrompt },
      { role: "user" as const, content: message },
    ];

    const provider = getProviderFromModel(model);
    const envForThinking = getAnthropicCotEnv(c.env);
    const agentThinkingBudget = parseThinkingBudgetFromCharacterSettings(
      character.settings,
    );
    const effectiveThinkingBudget = resolveAnthropicThinkingBudgetTokens(
      model,
      envForThinking,
      agentThinkingBudget,
    );
    const baseOutputTokens = DEFAULT_BILLING_OUTPUT_ESTIMATE_TOKENS;
    const estimatedOutputTokens =
      effectiveThinkingBudget != null
        ? baseOutputTokens + effectiveThinkingBudget
        : baseOutputTokens;
    const access = authUser.access;
    if (!access)
      throw new ApiError(
        503,
        "service_unavailable",
        "Agent inference is warming.",
      );
    const estimatedBaseCost = bufferedRequestEstimate(
      readonlyTokenCost(
        access,
        estimateTokens(messages.map((message) => message.content).join(" ")),
        estimatedOutputTokens,
      ),
    );
    const requestId = `agent-mcp:${character.id}:${crypto.randomUUID()}`;
    let admission: ReturnType<typeof admitReadonlyInference>;
    try {
      admission = admitReadonlyInference(access, {
        context: {
          organizationId: authUser.organization_id,
          userId: authUser.id,
          apiKeyId: authUser.apiKeyId ?? null,
          model,
          provider,
          billingSource: resolveAiProviderSource(model) ?? "gateway",
          requestId,
          description: `Agent MCP: ${character.name} (${model})`,
        },
        apiKeyId: authUser.apiKeyId ?? null,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        flatCost: {
          baseTotalCost: estimatedBaseCost,
          platformMarkup: 0,
          totalCost: estimatedBaseCost,
        },
        executionCtx: authUser.executionCtx,
        atomicProviderBoundary: Boolean(authUser.executionCtx),
      });
    } catch (error) {
      // error-policy:J1 the route boundary translates the expected credit
      // refusal and lets unexpected reservation failures reach the owner path.
      const denial = resolveInferenceCredentialAdmissionDenial(error, {
        route: "agent_mcp",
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
      logger.info("[Agent MCP] Invoking configured provider", {
        agentId: character.id,
        model,
        thinkingBudgetTokens: effectiveThinkingBudget,
      });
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
        messages,
        ...mergeAnthropicCotProviderOptions(
          model,
          envForThinking,
          // Feed the already-resolved effective budget, not the raw character
          // setting. Idempotent: a positive budget re-resolves to itself and
          // `0` re-resolves to off, so the provider's thinking policy is exactly
          // what was priced — never a recomputed, divergent value (#16148).
          effectiveThinkingBudget ?? 0,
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
            logger.error("[Agent MCP] Final usage overage was not collected", {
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
          logger.error("[Agent MCP] Deferred settlement failed", {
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
          content: [{ type: "text", text: fullText }],
          _meta: {
            admittedOutputTokens: estimatedOutputTokens,
            cost: {
              base: actualBaseCost,
              markup: 0,
              total: actualBaseCost,
            },
            usage: {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
            },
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
        return mcpAuthError(c, error, rpcId ?? null);
      }
      logger.error("[Agent MCP] Error generating response", {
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
          message: safeUnknownErrorMessage(error),
        },
        id: rpcId,
      });
    }
  }

  return c.json({
    jsonrpc: "2.0",
    error: { code: -32601, message: `Unknown tool: ${name}` },
    id: rpcId,
  });
}

app.options("/", (c) =>
  c.body(null, 204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
  }),
);

export default app;
