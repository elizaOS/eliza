/**
 * Streams the dashboard chat protocol for organization and anonymous callers.
 *
 * Worker requests authorize, moderate, and admit exclusively from cache-backed
 * state before provider dispatch. Billing, analytics, conversation writes, and
 * anonymous counter mirrors run under `waitUntil`.
 */

import type { AnonymousSession } from "@elizaos/cloud-shared/db/repositories/anonymous-sessions";
import { failureResponse } from "@elizaos/cloud-shared/lib/api/cloud-worker-errors";
import { resolveModel } from "@elizaos/cloud-shared/lib/models";
import { estimateTokens } from "@elizaos/cloud-shared/lib/pricing";
import {
  mergeAnthropicCotProviderOptions,
  resolveAnthropicThinkingBudgetTokens,
} from "@elizaos/cloud-shared/lib/providers/anthropic-thinking";
import {
  fundedProviderRouting,
  getAiProviderConfigurationError,
  getLanguageModel,
  hasLanguageModelProviderConfigured,
  isProviderConfigurationError,
  resolveAiProviderSource,
} from "@elizaos/cloud-shared/lib/providers/language-model";
import { billUsage } from "@elizaos/cloud-shared/lib/services/ai-billing";
import { AiPricingCacheUnavailableError } from "@elizaos/cloud-shared/lib/services/ai-pricing/cache";
import {
  type AnonymousChatGateCredential,
  commitAnonymousChatSlot,
  markAnonymousChatSlotDispatched,
  reserveAnonymousChatSlot,
  resolveAnonymousChatContext,
} from "@elizaos/cloud-shared/lib/services/anonymous-chat-admission";
import { anonymousSessionsService } from "@elizaos/cloud-shared/lib/services/anonymous-sessions";
import { conversationsService } from "@elizaos/cloud-shared/lib/services/conversations";
import {
  type CreditReconciliationResult,
  type CreditReservation,
  creditsService,
  DEFAULT_OUTPUT_TOKENS,
  InsufficientCreditsError,
} from "@elizaos/cloud-shared/lib/services/credits";
import { generationsService } from "@elizaos/cloud-shared/lib/services/generations";
import { InferenceBillingUnavailableError } from "@elizaos/cloud-shared/lib/services/inference-billing-fast-path";
import { isKnownUnacceptedProviderError } from "@elizaos/cloud-shared/lib/services/inference-provider-outcome";
import { InferenceAdmissionUnavailableError } from "@elizaos/cloud-shared/lib/services/organization-inference-admission";
import {
  admitReadonlyInference,
  hasInferenceCredential,
  type ReadonlyInferenceAccess,
  readOnlyInference,
} from "@elizaos/cloud-shared/lib/services/readonly-inference";
import { usageService } from "@elizaos/cloud-shared/lib/services/usage";
import { createCreditReservationSettler } from "@elizaos/cloud-shared/lib/utils/credit-reservation";
import { decodeRequestJson } from "@elizaos/cloud-shared/lib/utils/json-parsing";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import { getRouteTimeoutMs } from "@elizaos/cloud-shared/lib/utils/request-timeout";
import { settleOffResponsePath } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import type {
  AppContext,
  AppEnv,
} from "@elizaos/cloud-shared/types/cloud-worker-env";
import { assertModelOutputComplete } from "@elizaos/core";
import { convertToModelMessages, streamText, type UIMessage } from "ai";
import { Hono } from "hono";
import {
  resolveInferenceCredentialAdmissionDenial,
  serveGenerativeInference,
} from "../../src/lib/generative-route-auth";

const ROUTE_MAX_DURATION = 800;
const DEFAULT_MIN_OUTPUT_TOKENS = 4096;
const VALID_MESSAGE_ROLES = ["user", "assistant", "system", "tool"] as const;

type ValidRole = (typeof VALID_MESSAGE_ROLES)[number];
type ChatBillingUser = {
  id: string;
  organization_id?: string | null;
};
type ApiKeyIdentity = { id: string };
type ExecutionContextLike = {
  waitUntil(promise: Promise<unknown>): void;
};

function isValidRole(role: string): role is ValidRole {
  return VALID_MESSAGE_ROLES.includes(role as ValidRole);
}

function normalizeMessages(
  messages: Array<{
    role: string;
    content?: string | string[];
    parts?: Array<{ type: string; text?: string }>;
  }>,
): UIMessage[] {
  return messages.map((message, index) => {
    if (!isValidRole(message.role)) {
      throw new Error(
        `Invalid message role "${message.role}" at index ${index}. Valid roles: ${VALID_MESSAGE_ROLES.join(", ")}`,
      );
    }
    if (message.parts && Array.isArray(message.parts)) {
      return message as UIMessage;
    }
    const content =
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content.join("")
          : "";
    return {
      role: message.role,
      parts: [{ type: "text" as const, text: content }],
    } as UIMessage;
  });
}

function extractTextFromParts(
  parts: Array<{ type: string; text?: string }>,
): string {
  return parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function retryableUnavailableResponse(c: AppContext, area: string): Response {
  return c.json(
    { error: `${area} authorization is unavailable. Retry shortly.` },
    503,
    { "Retry-After": "1" },
  );
}

type AnonymousLimitResponse =
  | {
      reason: "message_limit";
      remaining: number;
      limit: number;
    }
  | {
      reason: "hourly_limit";
      remaining: number;
      limit: number;
      retryAfter: number;
    };

function anonymousLimitResponse(
  c: AppContext,
  limitResult: AnonymousLimitResponse,
): Response {
  const error =
    limitResult.reason === "message_limit"
      ? `You've reached your free message limit (${limitResult.limit} messages). Sign up to continue chatting!`
      : "You've reached the hourly rate limit. Please wait an hour or sign up for unlimited access.";
  const body = {
    error,
    requiresSignup: true,
    reason: limitResult.reason,
    limit: limitResult.limit,
    remaining: limitResult.remaining,
  };
  if (limitResult.reason === "hourly_limit") {
    return c.json(body, 429, {
      "Retry-After": String(limitResult.retryAfter),
    });
  }
  return c.json(body, 429);
}

const app = new Hono<AppEnv>();

app.post("/", (c) => serveGenerativeInference(c, dashboardChat));

async function dashboardChat(
  c: AppContext,
  executionCtx: ExecutionContextLike,
): Promise<Response> {
  let settleReservation:
    | ((actualCost: number) => Promise<CreditReconciliationResult | null>)
    | null = null;
  let settleUnknownReservation:
    | (() => Promise<CreditReconciliationResult | null>)
    | null = null;
  let markProviderDispatched: (() => Promise<void>) | undefined;
  let billingReservation: CreditReservation | undefined;
  let refundAnonymousMessageSlot: (() => Promise<void>) | null = null;
  let commitAnonymousMessageSlot: (() => Promise<void>) | null = null;
  let providerDispatchStarted = false;
  let providerLogContext:
    | { requestId: string; userId: string; model: string }
    | undefined;

  try {
    const decodedBody = await decodeRequestJson(c.req);
    const body = decodedBody.ok ? decodedBody.value : undefined;
    const bodyIsObject = Boolean(body && typeof body === "object");
    const preflightMessages = bodyIsObject
      ? (body as { messages?: unknown }).messages
      : undefined;
    const requestIsValid =
      bodyIsObject &&
      Array.isArray(preflightMessages) &&
      preflightMessages.length > 0;
    const invalidRequestResponse =
      !decodedBody.ok || !bodyIsObject
        ? c.json({ error: "Invalid JSON body" }, 400)
        : !requestIsValid
          ? c.json({ error: "At least one message is required" }, 400)
          : undefined;

    let user: ChatBillingUser;
    let apiKey: ApiKeyIdentity | undefined;
    let isAnonymous = false;
    let anonymousSession: Pick<
      AnonymousSession,
      "id" | "session_token" | "message_count" | "messages_limit"
    > | null = null;
    let anonymousCredential: AnonymousChatGateCredential | null = null;
    if (invalidRequestResponse) return invalidRequestResponse;
    const {
      messages: rawMessages,
      id,
      tier,
    } = body as {
      messages?: Array<{
        role: string;
        content?: string;
        parts?: Array<{ type: string; text?: string }>;
        metadata?: unknown;
      }>;
      id?: string;
      tier?: string;
    };
    if (!rawMessages?.length) {
      return c.json({ error: "Messages array cannot be empty" }, 400);
    }

    let messages: UIMessage[];
    try {
      messages = normalizeMessages(rawMessages);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Invalid message role")
      ) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }

    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const tierOrModel = tier || (id && !UUID_RE.test(id) ? id : undefined);
    const modelConfig = resolveModel(tierOrModel);
    const selectedModel = modelConfig.modelId;
    const provider = modelConfig.provider;
    let access: ReadonlyInferenceAccess | undefined;
    const platformBillingSource =
      resolveAiProviderSource(selectedModel) ?? "gateway";
    if (hasInferenceCredential(c.req.raw)) {
      const decision = await readOnlyInference(
        c.req.raw,
        {
          service: "chat",
          requestedModel: selectedModel,
          priceModel: selectedModel,
          provider,
          billingSource: platformBillingSource,
          affiliateCode: c.req.header("X-Affiliate-Code"),
        },
        executionCtx,
      );
      if (decision.kind === "denied")
        return c.json(
          { error: decision.message, code: decision.code },
          decision.status,
          decision.status === 503 ? { "Retry-After": "1" } : undefined,
        );
      access = decision;
      user = { id: access.ctx.userId, organization_id: access.ctx.orgId };
      apiKey = access.ctx.apiKeyId ? { id: access.ctx.apiKeyId } : undefined;
    } else {
      const decision = await resolveAnonymousChatContext(
        c.req.raw,
        executionCtx,
      );
      if (decision.kind === "missing" || decision.kind === "rejected")
        return c.json({ error: "Authentication required" }, 401);
      if (decision.kind === "unavailable")
        return retryableUnavailableResponse(c, "Anonymous session");
      if (decision.kind === "limited")
        return anonymousLimitResponse(c, decision);
      if (decision.blocked)
        return c.json(
          {
            error:
              "Your account has been suspended due to policy violations. Please contact support.",
          },
          403,
        );
      anonymousCredential = decision.credential;
      user = { id: anonymousCredential.context.userId, organization_id: null };
      anonymousSession = {
        id: anonymousCredential.context.sessionId,
        session_token: "",
        message_count: anonymousCredential.context.messageCount,
        messages_limit: anonymousCredential.context.messagesLimit,
      };
      isAnonymous = true;
    }
    const lastRawMessage = rawMessages[rawMessages.length - 1];
    const metadata =
      lastRawMessage?.metadata && typeof lastRawMessage.metadata === "object"
        ? (lastRawMessage.metadata as { conversationId?: string })
        : null;
    const conversationId = metadata?.conversationId;

    if (
      !access?.pooledCredential &&
      !hasLanguageModelProviderConfigured(selectedModel)
    ) {
      return c.json({ error: getAiProviderConfigurationError() }, 503);
    }

    // Chat content is not moderated, synchronously or in the background.
    // Account standing is part of the cached auth decision above.

    const requestId = crypto.randomUUID();
    providerLogContext = {
      requestId,
      userId: user.id,
      model: selectedModel,
    };
    if (anonymousCredential) {
      const credential = anonymousCredential;
      let terminal: Promise<void> | undefined;
      const commit = async () => {
        const admission = await reserveAnonymousChatSlot(
          credential,
          requestId,
          executionCtx,
        );
        if (admission.kind === "admitted") {
          await markAnonymousChatSlotDispatched(admission.lease);
          await commitAnonymousChatSlot(admission.lease);
        }
        if (admission.kind === "unavailable")
          throw new Error("Anonymous usage settlement is unavailable");
      };
      commitAnonymousMessageSlot = () => (terminal ??= commit());
      refundAnonymousMessageSlot = () => (terminal ??= Promise.resolve());
    }
    const cotBudget = resolveAnthropicThinkingBudgetTokens(
      selectedModel,
      process.env,
    );
    const estimatedInputTokens = estimateTokens(
      messages.map((message) => extractTextFromParts(message.parts)).join(" "),
    );
    const estimatedOutputTokens =
      cotBudget != null
        ? cotBudget + DEFAULT_MIN_OUTPUT_TOKENS
        : DEFAULT_OUTPUT_TOKENS;
    const billingSource = access?.pooledCredential
      ? "gateway"
      : platformBillingSource;
    const affiliateCode = isAnonymous
      ? null
      : (c.req.header("X-Affiliate-Code") ?? null);

    if (access && user.organization_id) {
      try {
        const admission = admitReadonlyInference(access, {
          context: {
            organizationId: user.organization_id,
            userId: user.id,
            apiKeyId: apiKey?.id,
            model: selectedModel,
            provider,
            billingSource,
            affiliateCode,
            requestId,
          },
          estimatedInputTokens,
          estimatedOutputTokens,
          apiKeyId: apiKey?.id,
          affiliateCode,
          executionCtx,
        });
        settleReservation = admission.settle;
        settleUnknownReservation = admission.settleUnknown;
        markProviderDispatched = admission.markProviderDispatched;
        billingReservation = admission.reservation;
      } catch (error) {
        const denial = resolveInferenceCredentialAdmissionDenial(error, {
          route: "chat",
          traceId: c.get("traceId") ?? c.get("requestId"),
        });
        if (denial) {
          return c.json(
            {
              error: denial.message,
              code: denial.code,
              reason: denial.reason,
            },
            denial.status,
          );
        }
        if (error instanceof InsufficientCreditsError) {
          return c.json(
            { error: "Insufficient balance", details: error.message },
            402,
          );
        }
        if (
          error instanceof InferenceAdmissionUnavailableError ||
          error instanceof InferenceBillingUnavailableError ||
          error instanceof AiPricingCacheUnavailableError
        ) {
          return retryableUnavailableResponse(c, "Billing");
        }
        throw error;
      }
    } else {
      const reservation = creditsService.createAnonymousReservation();
      const settle = createCreditReservationSettler(reservation);
      settleReservation = settle;
      settleUnknownReservation = () => settle(reservation.reservedAmount);
      billingReservation = reservation;
    }

    if (!settleReservation || !settleUnknownReservation) {
      throw new Error("Chat inference admission did not return settlers");
    }

    const routeTimeoutMs = getRouteTimeoutMs(ROUTE_MAX_DURATION);
    const languageModel = getLanguageModel(
      selectedModel,
      access?.pooledCredential,
      undefined,
      fundedProviderRouting(billingReservation?.routerTerms),
    );
    const modelMessages = await convertToModelMessages(messages);
    if (
      anonymousCredential &&
      Date.now() >= anonymousCredential.context.expiresAtMs
    ) {
      return c.json({ error: "Anonymous session expired" }, 401);
    }
    await markProviderDispatched?.();
    providerDispatchStarted = true;
    const result = streamText({
      maxOutputTokens: estimatedOutputTokens,
      maxRetries: 0,
      model: languageModel,
      system:
        "Powered by elizaOS. Provide clear, accurate, and helpful responses about AI agents, development, and technology.",
      messages: modelMessages,
      abortSignal: c.req.raw.signal,
      timeout: routeTimeoutMs,
      ...mergeAnthropicCotProviderOptions(
        selectedModel,
        process.env,
        cotBudget ?? undefined,
      ),
      onFinish: async ({ text, usage, finishReason }) => {
        await settleOffResponsePath(executionCtx, async () => {
          if (!usage) {
            await settleUnknownReservation?.();
            await commitAnonymousMessageSlot?.();
            logger.error("chat-api", "Provider finished without usage", {
              requestId,
              userId: user.id,
              model: selectedModel,
            });
            return;
          }

          try {
            const billing = await billUsage(
              {
                organizationId: user.organization_id || "anonymous",
                userId: user.id,
                apiKeyId: apiKey?.id,
                model: selectedModel,
                provider,
                billingSource,
                affiliateCode,
                requestId,
              },
              usage,
              billingReservation,
            );
            await settleReservation?.(billing.totalCost);
            await commitAnonymousMessageSlot?.();

            if (isAnonymous && anonymousSession) {
              await anonymousSessionsService.addTokenUsage(
                anonymousSession.id,
                (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
              );
            }

            const userMessage = messages[messages.length - 1];
            if (conversationId) {
              await conversationsService.addMessageWithSequence(
                conversationId,
                {
                  role: "user",
                  content: extractTextFromParts(userMessage.parts),
                  model: selectedModel,
                  tokens: usage.inputTokens,
                  cost: String(billing.inputCost),
                },
              );
              await conversationsService.addMessageWithSequence(
                conversationId,
                {
                  role: "assistant",
                  content: text,
                  model: selectedModel,
                  tokens: usage.outputTokens,
                  cost: String(billing.outputCost),
                },
              );
            }

            if (user.organization_id) {
              const usageRecord = await usageService.create({
                organization_id: user.organization_id,
                user_id: user.id,
                api_key_id: apiKey?.id || null,
                type: "chat",
                model: selectedModel,
                provider,
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                input_cost: String(billing.inputCost),
                output_cost: String(billing.outputCost),
                is_successful: true,
              });
              if (apiKey) {
                await generationsService.create({
                  organization_id: user.organization_id,
                  user_id: user.id,
                  api_key_id: apiKey.id,
                  type: "chat",
                  model: selectedModel,
                  provider,
                  prompt: extractTextFromParts(userMessage.parts),
                  status: "completed",
                  content: text,
                  tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
                  cost: String(billing.totalCost),
                  credits: String(billing.totalCost),
                  usage_record_id: usageRecord.id,
                  completed_at: new Date(),
                  result: {
                    text,
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    totalTokens:
                      (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
                  },
                });
              }
            }

            logger.info("chat-api", "Cost charged", {
              requestId,
              totalCost: billing.totalCost,
              inputCost: billing.inputCost,
              outputCost: billing.outputCost,
            });
          } catch (error) {
            try {
              await settleUnknownReservation?.();
              await commitAnonymousMessageSlot?.();
            } catch (settlementError) {
              logger.error(
                "chat-api",
                "Unknown-cost settlement failed after provider completion",
                {
                  requestId,
                  error:
                    settlementError instanceof Error
                      ? settlementError.message
                      : String(settlementError),
                },
              );
            }
            // error-policy:J7 this response has already streamed; the provider
            // usage and conservative settlement remain observable in logs.
            logger.error("chat-api", "Deferred chat persistence failed", {
              requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
        assertModelOutputComplete({
          finishReason,
          provider,
          model: selectedModel,
        });
      },
      onAbort: async () => {
        await settleOffResponsePath(executionCtx, async () => {
          await commitAnonymousMessageSlot?.();
          await settleUnknownReservation?.();
        });
        logger.info("chat-api", "Aborted chat stream", {
          requestId,
          userId: user.id,
          model: selectedModel,
        });
      },
      onError: async ({ error }: { error: unknown }) => {
        await settleOffResponsePath(executionCtx, async () => {
          if (isKnownUnacceptedProviderError(error)) {
            await refundAnonymousMessageSlot?.();
            await settleReservation?.(0);
          } else {
            await commitAnonymousMessageSlot?.();
            await settleUnknownReservation?.();
          }
        });
        logger.error("chat-api", "Stream provider error", {
          requestId,
          userId: user.id,
          model: selectedModel,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });

    const streamResponse = result.toUIMessageStreamResponse();
    if (!streamResponse.body) return streamResponse;

    // Backstop: the SDK can tear down its UI-message stream without ever
    // invoking onFinish/onAbort/onError (an encoding-path throw, or a client
    // cancel racing ahead of the abort callback) — the exact gap the
    // /v1/chat/completions and /v1/messages stream-catch backstops close. Wrap
    // the response body so a read failure or cancellation still settles the
    // admission instead of leaking the hold to the 20-minute lease alarm.
    // Every settler here is first-call-wins idempotent and the anonymous
    // commit/refund is single-flighted, so a callback that already settled
    // makes this a no-op.
    const settleStreamTeardown = (error?: unknown) =>
      settleOffResponsePath(executionCtx, async () => {
        if (error !== undefined && isKnownUnacceptedProviderError(error)) {
          await refundAnonymousMessageSlot?.();
          await settleReservation?.(0);
        } else {
          // Same terminal decision as onAbort/ambiguous onError: delivered
          // provider work with unknown cost retains the admitted estimate.
          await commitAnonymousMessageSlot?.();
          await settleUnknownReservation?.();
        }
      });
    const upstreamReader = streamResponse.body.getReader();
    const guardedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await upstreamReader.read();
          if (next.done) {
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          await settleStreamTeardown(error);
          logger.error("chat-api", "UI-message stream failed mid-flight", {
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
          // error-policy:J1 surface the SDK stream failure to the client after
          // the settlement backstop has run.
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await upstreamReader.cancel(reason);
        } finally {
          await settleStreamTeardown();
        }
      },
    });
    return new Response(guardedBody, {
      status: streamResponse.status,
      statusText: streamResponse.statusText,
      headers: streamResponse.headers,
    });
  } catch (error) {
    await settleOffResponsePath(executionCtx, async () => {
      if (
        !providerDispatchStarted ||
        isProviderConfigurationError(error) ||
        isKnownUnacceptedProviderError(error)
      ) {
        await refundAnonymousMessageSlot?.();
        await settleReservation?.(0);
      } else {
        await commitAnonymousMessageSlot?.();
        await settleUnknownReservation?.();
      }
    });
    const credentialDenial = resolveInferenceCredentialAdmissionDenial(error, {
      route: "chat",
      traceId: c.get("traceId") ?? c.get("requestId"),
    });
    if (credentialDenial) {
      return c.json(
        {
          error: credentialDenial.message,
          code: credentialDenial.code,
          reason: credentialDenial.reason,
        },
        credentialDenial.status,
      );
    }
    if (error instanceof InsufficientCreditsError) {
      logger.error("chat-api", "Provider dispatch admission denied", {
        ...providerLogContext,
        phase: "provider_dispatch",
        error: error.message,
      });
      return c.json(
        { error: "Insufficient balance", details: error.message },
        402,
      );
    }
    if (
      error instanceof InferenceAdmissionUnavailableError ||
      error instanceof InferenceBillingUnavailableError
    ) {
      logger.error("chat-api", "Provider dispatch admission failed closed", {
        ...providerLogContext,
        phase: "provider_dispatch",
        error: error.message,
        cause:
          error.cause instanceof Error
            ? `${error.cause.name}: ${error.cause.message}`
            : undefined,
      });
      return retryableUnavailableResponse(c, "Billing");
    }
    logger.error("chat-api", "Error processing chat", {
      error: error instanceof Error ? error.message : String(error),
    });
    return failureResponse(c, error);
  }
}

export default app;
