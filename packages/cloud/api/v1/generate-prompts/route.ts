/**
 * POST /api/v1/generate-prompts
 *
 * Streaming agent-concept generator (Pattern A: AI SDK
 * `toTextStreamResponse()`). Returns a `ReadableStream` Response —
 * Hono passes it through unchanged.
 */

import { failureResponse } from "@elizaos/cloud-shared/lib/api/cloud-worker-errors";
import { estimateTokens } from "@elizaos/cloud-shared/lib/pricing";
import {
  fundedProviderRouting,
  getLanguageModel,
  resolveAiProviderSource,
} from "@elizaos/cloud-shared/lib/providers/language-model";
import { billUsage } from "@elizaos/cloud-shared/lib/services/ai-billing";
import { isKnownUnacceptedProviderError } from "@elizaos/cloud-shared/lib/services/inference-provider-outcome";
import {
  admitReadonlyInference,
  readOnlyInference,
} from "@elizaos/cloud-shared/lib/services/readonly-inference";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import { afterInferenceBody } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { assertModelOutputComplete } from "@elizaos/core";
import { streamText } from "ai";
import { Hono } from "hono";
import {
  asGenerativeCacheApiError,
  serveGenerativeInference,
} from "../../src/lib/generative-route-auth";

const app = new Hono<AppEnv>();
const model = "gpt-4o";
const provider = "openai";
const maxOutputTokens = 128;

app.post("/", (c) =>
  serveGenerativeInference(c, async (c, lifetime) => {
    try {
      const platformSource = resolveAiProviderSource(model) ?? "bitrouter";
      const access = await readOnlyInference(
        c.req.raw,
        {
          service: "chat",
          input: "text",
          requestedModel: model,
          priceModel: model,
          provider,
          billingSource: platformSource,
        },
        lifetime,
      );
      if (access.kind === "denied") {
        const retry =
          access.status === 503 ? { retryAfterSeconds: 1 } : undefined;
        return c.json(
          {
            success: false,
            error: access.message,
            code: access.code,
            ...retry,
          },
          access.status,
          retry ? { "Retry-After": "1" } : undefined,
        );
      }

      const body = ((await c.req.json().catch(() => ({}))) ?? {}) as {
        seed?: string | number;
      };
      const promptSeed =
        typeof body.seed === "string" || typeof body.seed === "number"
          ? String(body.seed)
          : String(Date.now());
      const systemPrompt = `Generate 4 SHORT, USEFUL agent concepts (max 8 words each) that are DIVERSE and practical for real-world utility.

CRITICAL: Focus on UTILITY-BASED agents that help with real tasks. Mix different domains:
- Business & productivity (sales, support, analytics, scheduling)
- Creative & content (writing, design, research, editing)
- Technical & development (coding, debugging, documentation, DevOps)
- Personal & lifestyle (fitness, finance, learning, wellness)
- Communication & social (community management, translation, moderation)

Keep concepts:
- SHORT (5-8 words maximum)
- PRACTICAL (real utility, not fantasy)
- SPECIFIC (clear use case)
- VARIED (different industries/domains)

Examples of GOOD prompts:
- "Technical documentation writer with dry humor"
- "Personal finance advisor for freelancers"
- "Code reviewer focused on security best practices"
- "Social media content strategist for startups"
- "Customer support specialist with endless patience"
- "Data analyst explaining insights in simple terms"
- "Meeting notes summarizer with action items"
- "Fitness coach for busy professionals"

BAD prompts (too long, too fantasy):
- "Renaissance alchemist trapped in simulation..."
- "Time-traveling wizard from the year..."

Return ONLY a JSON array of exactly 4 strings, nothing else. No markdown, no explanation.

Random seed: ${promptSeed}`;
      const userPrompt =
        "Generate 4 short, practical agent concepts for real-world utility. Keep each under 8 words. Make them diverse across different domains.";
      const context = {
        organizationId: access.ctx.orgId,
        userId: access.ctx.userId,
        apiKeyId: access.ctx.apiKeyId,
        model,
        provider,
        billingSource: access.pooledCredential
          ? ("gateway" as const)
          : platformSource,
        requestId: `generate-prompts:${crypto.randomUUID()}`,
        description: "generate-prompts agent-concept suggestions",
      };
      const admission = admitReadonlyInference(access, {
        context,
        apiKeyId: context.apiKeyId,
        estimatedInputTokens: estimateTokens(`${systemPrompt}\n${userPrompt}`),
        estimatedOutputTokens: maxOutputTokens,
      });
      const languageModel = getLanguageModel(
        model,
        access.pooledCredential,
        undefined,
        fundedProviderRouting(admission.reservation?.routerTerms),
      );
      await admission.markProviderDispatched?.();
      let providerError: unknown;
      const result = streamText({
        model: languageModel,
        maxOutputTokens,
        maxRetries: 0,
        abortSignal: c.req.raw.signal,
        onError: ({ error }) => {
          providerError = error;
        },
        system: systemPrompt,
        prompt: userPrompt,
        temperature: 1.5,
        topP: 0.95,
        onFinish: ({ finishReason }) => {
          assertModelOutputComplete({
            finishReason,
            provider,
            model,
          });
        },
      });

      afterInferenceBody(lifetime, async () => {
        try {
          const usage = await result.usage;
          if (providerError !== undefined) throw providerError;
          const billing = await billUsage(
            context,
            usage,
            admission.reservation,
          );
          await admission.settle(billing.totalCost);
        } catch (error) {
          await (isKnownUnacceptedProviderError(providerError ?? error)
            ? admission.settle(0)
            : admission.settleUnknown());
          logger.error("[generate-prompts] usage billing failed", {
            requestId: context.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return result.toTextStreamResponse();
    } catch (error) {
      return failureResponse(c, asGenerativeCacheApiError(error) ?? error);
    }
  }),
);

export default app;
