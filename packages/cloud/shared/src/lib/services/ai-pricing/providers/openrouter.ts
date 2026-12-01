// Coordinates cloud service openrouter behavior behind route handlers.
import { z } from "zod";
import { toBitRouterModelId } from "../../../providers/model-id-translation";
import { getOpenRouterBaseURL, OPENROUTER_API_BASE_URL } from "../../../providers/provider-env";
import { logger } from "../../../utils/logger";
import { inferProviderFromCanonicalModel, parseNumericPrice } from "../dimensions";
import {
  type BitRouterCatalogModel,
  EXTERNAL_CACHE_TTL_MS,
  type PreparedPricingEntry,
} from "../types";

// OpenRouter publishes per-token USD prices (pricing.prompt / pricing.completion)
// for hundreds of language models with NO auth. We append these as LOW-PRIORITY
// (-1) fallback rows to the BitRouter gateway result so any model the API offers
// that BitRouter's catalog does not price (e.g. openai/gpt-5.5,
// anthropic/claude-haiku-4.5, x-ai/grok-4.20) still resolves a real price instead
// of 500-ing "Pricing unavailable". A live BitRouter price or a FORCED row
// (priority 0) always wins over these, so this never overrides a configured
// price — it only fills gaps. Same source the gpt-oss-120b forced row cites.
const OPENROUTER_MODELS_URL = OPENROUTER_API_BASE_URL + "/models";

const tokenRate = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .transform(Number)
  .pipe(z.number().finite().nonnegative());
const priceFields = {
  prompt: tokenRate.optional(),
  completion: tokenRate.optional(),
  input_cache_read: tokenRate.optional(),
  input_cache_write: tokenRate.optional(),
  input_cache_write_1h: tokenRate.optional(),
  internal_reasoning: tokenRate.optional(),
  image: tokenRate.optional(),
  audio: tokenRate.optional(),
  input_audio_cache: tokenRate.optional(),
  web_search: tokenRate.optional(),
  request: tokenRate.optional(),
};
const endpointPrice = z
  .object({
    ...priceFields,
    prompt: tokenRate,
    completion: tokenRate,
    overrides: z
      .array(z.strictObject({ ...priceFields, min_prompt_tokens: z.number().int().nonnegative() }))
      .optional(),
  })
  .strict();
const endpoint = z.object({
  tag: z.string().regex(/^[a-z0-9-]+(?:\/[a-z0-9.-]+)*$/),
  service_tier: z.null(),
  status: z.literal(0),
  context_length: z.number().int().positive(),
  max_completion_tokens: z.number().int().positive().nullable(),
  pricing: endpointPrice,
});
const qualifiedModel = z.object({
  data: z.object({
    id: z.string(),
    architecture: z.object({ output_modalities: z.array(z.string()) }),
    endpoints: z.array(z.unknown()),
  }),
});
export const routerTextTerms = z.object({
  model: z.string(),
  tag: z.string(),
  promptPerMillion: z.number().finite().nonnegative(),
  completionPerMillion: z.number().finite().nonnegative(),
  maximumUsd: z.number().finite().positive(),
  validUntil: z.number().int().positive(),
});
export type RouterTextTerms = z.infer<typeof routerTextTerms>;
export function openRouterWireModel(model: string): string {
  return toBitRouterModelId(model.replace(/^openrouter:/, ""));
}
const latestTextTerms = new Map<
  string,
  { until: number; result: Promise<RouterTextTerms | undefined> }
>();
export async function loadRouterTextTerms(requested: string): Promise<RouterTextTerms | undefined> {
  if (getOpenRouterBaseURL() !== OPENROUTER_API_BASE_URL) return;
  const model = openRouterWireModel(requested);
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(model)) return;
  const now = Date.now();
  const current = latestTextTerms.get(model);
  if (current && current.until > now) return current.result;
  if (latestTextTerms.size >= 1024)
    for (const [key, entry] of latestTextTerms) if (entry.until <= now) latestTextTerms.delete(key);
  if (!current && latestTextTerms.size >= 1024) return;
  const until = now + 60_000;
  const result = (async () => {
    const response = await fetch(OPENROUTER_MODELS_URL + "/" + model + "/endpoints", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) return;
    const parsed = qualifiedModel.safeParse(await response.json());
    if (!parsed.success) return;
    const data = parsed.data.data;
    if (data.id !== model || data.architecture.output_modalities.join() !== "text") return;
    const routingTags = data.endpoints.flatMap((row) => {
      const parsed = z.object({ tag: z.string() }).safeParse(row);
      return parsed.success ? [parsed.data.tag] : [];
    });
    let selected: RouterTextTerms | undefined;
    for (const raw of data.endpoints) {
      const candidate = endpoint.safeParse(raw);
      if (!candidate.success) continue;
      const { pricing, context_length, max_completion_tokens, tag } = candidate.data;
      if (routingTags.some((other) => other.startsWith(tag + "/"))) continue;
      const tiers = [pricing, ...(pricing.overrides ?? [])];
      if (tiers.some((tier) => (tier.request ?? 0) > 0)) continue;
      const prompt = Math.max(...tiers.map((tier) => tier.prompt ?? 0));
      const input =
        prompt +
        Math.max(
          0,
          ...tiers.flatMap((tier) => [
            tier.input_cache_read ?? 0,
            tier.input_cache_write ?? 0,
            tier.input_cache_write_1h ?? 0,
          ]),
        );
      const completion = Math.max(...tiers.map((tier) => tier.completion ?? 0));
      const output = completion + Math.max(0, ...tiers.map((tier) => tier.internal_reasoning ?? 0));
      const maximumUsd =
        input * context_length +
        output * Math.min(max_completion_tokens ?? context_length, context_length);
      if (
        maximumUsd <= 0 ||
        !Number.isFinite(maximumUsd) ||
        (selected && selected.maximumUsd <= maximumUsd)
      )
        continue;
      selected = {
        model,
        tag,
        promptPerMillion: prompt * 1e6,
        completionPerMillion: completion * 1e6,
        maximumUsd,
        validUntil: until,
      };
    }
    return selected;
  })().catch(() => undefined);
  latestTextTerms.set(model, { until, result });
  return result;
}

// Non-language families have dedicated pricing paths (image/video/tts/stt/
// embedding charge by image/second/character, not per token). Only language
// token pricing is mirrored from OpenRouter.
const NON_LANGUAGE_MODEL_ID = /image|embedding|whisper|\btts\b|audio|video|moderation/i;

export function buildOpenRouterPreparedEntries(
  model: BitRouterCatalogModel,
): PreparedPricingEntry[] {
  if (!model?.id || NON_LANGUAGE_MODEL_ID.test(model.id)) return [];

  const pricing = model.pricing ?? {};
  const provider = inferProviderFromCanonicalModel(model.id);
  const fetchedAt = new Date();
  const staleAfter = new Date(fetchedAt.getTime() + EXTERNAL_CACHE_TTL_MS);

  const buildEntry = (chargeType: "input" | "output", unitPrice: number): PreparedPricingEntry => ({
    billingSource: "bitrouter",
    provider,
    model: model.id,
    productFamily: "language",
    chargeType,
    unit: "token",
    unitPrice,
    sourceKind: "openrouter_catalog",
    sourceUrl: OPENROUTER_MODELS_URL,
    fetchedAt,
    staleAfter,
    // Fallback only — BitRouter live rows and FORCED rows (priority 0) win.
    priority: -1,
  });

  const entries: PreparedPricingEntry[] = [];
  // OpenRouter `prompt`/`completion` are USD per token (OpenRouter flat form),
  // used as-is — matching resolveTokenUnitPrice's flat-field handling.
  const promptPrice = parseNumericPrice(pricing.prompt);
  if (promptPrice != null) {
    entries.push(buildEntry("input", promptPrice));
  }
  const completionPrice = parseNumericPrice(pricing.completion);
  if (completionPrice != null) {
    entries.push(buildEntry("output", completionPrice));
  }
  return entries;
}

export async function fetchOpenRouterCatalogEntries(): Promise<PreparedPricingEntry[]> {
  try {
    const response = await fetch(OPENROUTER_MODELS_URL, {
      headers: {
        "User-Agent": "ElizaCloudPricingBot/1.0",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      logger.warn("[AI Pricing] OpenRouter catalog fetch failed", {
        status: response.status,
      });
      return [];
    }
    const payload = (await response.json()) as { data?: BitRouterCatalogModel[] };
    const models = Array.isArray(payload.data) ? payload.data : [];
    return models.flatMap((model) => buildOpenRouterPreparedEntries(model));
  } catch (error) {
    // Non-fatal: OpenRouter is a fallback price source. If it is unreachable the
    // BitRouter catalog + forced rows still resolve every configured model.
    logger.warn("[AI Pricing] OpenRouter catalog fetch error (non-fatal)", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
