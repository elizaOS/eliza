// Coordinates cloud service bitrouter behavior behind route handlers.
import { STATIC_TEXT_CATALOG_MODELS } from "../../../models/catalog";
import { getProviderKey } from "../../../providers/provider-env";
import { logger } from "../../../utils/logger";
import { type PricingChargeUnit, type PricingProductFamily } from "../../ai-pricing-definitions";
import { getCachedExternalEntries } from "../cache";
import { inferProviderFromCanonicalModel, parseNumericPrice } from "../dimensions";
import { stripVersionedSnapshotSuffix } from "../suffix-stripping";
import {
  type BitRouterCatalogModel,
  EXTERNAL_CACHE_TTL_MS,
  type PreparedPricingEntry,
} from "../types";
import { fetchOpenRouterCatalogEntries } from "./openrouter";

const CEREBRAS_PRICING_SOURCE_URL = "https://www.cerebras.ai/pricing";
// OpenRouter doesn't return a priced row from BitRouter for `openai/gpt-oss-120b`,
// which backs the still-served gateway `:nitro` and `:free` variants
// (BITROUTER_NITRO_TEXT_MODEL and BITROUTER_DEFAULT_FREE_MODEL in
// packages/cloud/shared/src/lib/models/catalog.ts). The cloud's default
// TEXT_SMALL is the Cerebras-native `qwen-3.8-27b`.
// Variant stripping in candidate-selection.ts collapses :nitro / :free to the
// base id, so one base entry covers every variant.
const OPENROUTER_PRICING_SOURCE_URL = "https://openrouter.ai/openai/gpt-oss-120b";

// BitRouter has no /v1/embeddings inbound route (live 404 with valid
// PROXY_TOKEN, confirmed in source: only 4 inbound POST routes, no
// ApiProtocol::Embeddings). The cloud-api getTextEmbeddingModel handler falls
// through to OpenAI Direct when the model id is `openai/text-embedding-*` or
// the bare `text-embedding-*`, and OPENAI_API_KEY is bound on the staging
// Worker — so the only piece missing for embeddings to bill correctly was a
// pricing row. Both bare and prefixed ids are emitted because plugin-elizacloud
// sends the bare id and plugin-openrouter sends the `openai/` prefixed form.
// Mirrors the gpt-oss-120b forced-pricing shape from PR #8307/#8319.
const OPENAI_EMBEDDING_PRICING_SOURCE_URL = "https://openai.com/api/pricing";

const FORCED_BITROUTER_PRICING: ReadonlyArray<{
  model: string;
  provider: string;
  productFamily: PricingProductFamily;
  unit: PricingChargeUnit;
  inputUnitPrice: number;
  outputUnitPrice: number;
  sourceUrl: string;
  priority?: number;
  // Provenance override for rows that ride this forced list but are not
  // BitRouter-billed (default "bitrouter" — the shared catalog key).
  billingSource?: PreparedPricingEntry["billingSource"];
  metadata?: Record<string, unknown>;
}> = [
  {
    model: "cerebras:qwen-3.8-27b",
    provider: "cerebras",
    productFamily: "language",
    unit: "token",
    inputUnitPrice: 0.00000099,
    outputUnitPrice: 0.00000149,
    sourceUrl: "https://inference-docs.cerebras.ai/models/qwen-3.8-27b",
    metadata: {
      sourceNote: "Cerebras paid-tier Qwen 3.8 27B price: $0.99/$1.49 per 1M tokens (2026-09-04).",
    },
  },
  {
    model: "cerebras:gemma-4-31b",
    provider: "cerebras",
    productFamily: "language",
    unit: "token",
    inputUnitPrice: 0.00000099,
    outputUnitPrice: 0.00000149,
    sourceUrl: CEREBRAS_PRICING_SOURCE_URL,
    metadata: {
      sourceNote: "Cerebras Gemma 4 31B price converted from $0.99/$1.49 per 1M tokens.",
    },
  },
  {
    model: "cerebras:gpt-oss-120b",
    provider: "cerebras",
    productFamily: "language",
    unit: "token",
    inputUnitPrice: 0.00000035,
    outputUnitPrice: 0.00000075,
    sourceUrl: CEREBRAS_PRICING_SOURCE_URL,
    metadata: {
      sourceNote: "Cerebras Developer tier price converted from $0.35/$0.75 per 1M tokens.",
    },
  },
  {
    model: "cerebras:zai-glm-4.7",
    provider: "cerebras",
    productFamily: "language",
    unit: "token",
    inputUnitPrice: 0.00000225,
    outputUnitPrice: 0.00000275,
    sourceUrl: CEREBRAS_PRICING_SOURCE_URL,
    metadata: {
      sourceNote: "Cerebras Developer tier price converted from $2.25/$2.75 per 1M tokens.",
    },
  },
  {
    model: "openai/gpt-oss-120b",
    provider: "openai",
    productFamily: "language",
    unit: "token",
    // $0.10 / 1M input tokens
    inputUnitPrice: 0.0000001,
    // $0.50 / 1M output tokens
    outputUnitPrice: 0.0000005,
    sourceUrl: OPENROUTER_PRICING_SOURCE_URL,
    metadata: {
      sourceNote:
        "Estimate from OpenRouter public pricing (2026-06-07). Replace once BitRouter catalog returns a priced row for openai/gpt-oss-120b.",
    },
  },
  // text-embedding-3-small — $0.02 / 1M input tokens
  {
    model: "openai/text-embedding-3-small",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.00000002,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-3-small at $0.02/1M tokens. Forced row because BitRouter has no /v1/embeddings route — cloud-api falls through to OpenAI Direct.",
    },
  },
  {
    model: "text-embedding-3-small",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.00000002,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-3-small at $0.02/1M tokens. Bare-id variant for plugin-elizacloud, which sends the unprefixed id.",
    },
  },
  // text-embedding-3-large — $0.13 / 1M input tokens
  {
    model: "openai/text-embedding-3-large",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.00000013,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-3-large at $0.13/1M tokens. Forced row because BitRouter has no /v1/embeddings route — cloud-api falls through to OpenAI Direct.",
    },
  },
  {
    model: "text-embedding-3-large",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.00000013,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-3-large at $0.13/1M tokens. Bare-id variant for plugin-elizacloud, which sends the unprefixed id.",
    },
  },
  // text-embedding-ada-002 — $0.10 / 1M input tokens
  {
    model: "openai/text-embedding-ada-002",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.0000001,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-ada-002 at $0.10/1M tokens. Forced row because BitRouter has no /v1/embeddings route — cloud-api falls through to OpenAI Direct.",
    },
  },
  {
    model: "text-embedding-ada-002",
    provider: "openai",
    productFamily: "embedding",
    unit: "token",
    inputUnitPrice: 0.0000001,
    outputUnitPrice: 0,
    sourceUrl: OPENAI_EMBEDDING_PRICING_SOURCE_URL,
    priority: -1,
    metadata: {
      sourceNote:
        "OpenAI public pricing: text-embedding-ada-002 at $0.10/1M tokens. Bare-id variant for plugin-elizacloud, which sends the unprefixed id.",
    },
  },
];

const cerebrasTariffs = new Map(
  FORCED_BITROUTER_PRICING.filter((row) => row.provider === "cerebras").map((row) => {
    const model = row.model.slice("cerebras:".length);
    const supported = model === "qwen-3.8-27b" || model === "gpt-oss-120b";
    const context = supported
      ? STATIC_TEXT_CATALOG_MODELS.find((item) => item.id === model)?.context_window
      : undefined;
    const maximumRequestUsd = context && context * (row.inputUnitPrice + row.outputUnitPrice);
    return [model, { ...row, maximumRequestUsd }] as const;
  }),
);

const standardOpenAIText = new Map([
  [
    "gpt-5.4-mini",
    { context: 400_000, maxOutput: 128_000, input: 0.75, cached: 0.075, output: 4.5 },
  ],
  ["gpt-5-mini", { context: 400_000, maxOutput: 128_000, input: 0.25, cached: 0.025, output: 2 }],
  ["gpt-4o", { context: 128_000, maxOutput: 16_384, input: 2.5, cached: 1.25, output: 10 }],
]);
export function standardOpenAITextTariff(model: string) {
  const base = getProviderKey("OPENAI_BASE_URL")?.replace(/\/+$/, "");
  if (base && base !== "https://api.openai.com/v1") return;
  return standardOpenAIText.get(model.replace(/^openai[/:]/, ""));
}

export function cerebrasTokenTariff(model: string) {
  return cerebrasTariffs.get(model);
}

function bitRouterModelsUrl(): string {
  // The model + pricing catalog comes from OpenRouter (same catalog BitRouter
  // proxied; `pricing.prompt`/`pricing.completion` are per-token USD).
  const baseUrl = (getProviderKey("OPENROUTER_BASE_URL") ?? "https://openrouter.ai/api/v1").replace(
    /\/+$/,
    "",
  );
  const apiBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  return `${apiBaseUrl}/models`;
}

function inferBitRouterProductFamily(model: BitRouterCatalogModel): PricingProductFamily {
  if (model.id.includes("embedding")) {
    return "embedding";
  }
  const outputModalities = model.architecture?.output_modalities;
  if (Array.isArray(outputModalities) && outputModalities.length > 0) {
    if (outputModalities.includes("image") && !outputModalities.includes("text")) {
      return "image";
    }
    return "language";
  }
  const modality = model.architecture?.modality ?? "";
  const arrowIdx = modality.indexOf("->");
  const outputs = arrowIdx >= 0 ? modality.slice(arrowIdx + 2) : modality;
  if (outputs.includes("image") && !outputs.includes("text")) {
    return "image";
  }
  return "language";
}

function nestedPrice(pricing: Record<string, unknown>, group: string, key: string): unknown {
  const value = pricing[group];
  if (!value || typeof value !== "object") return undefined;
  return (value as Record<string, unknown>)[key];
}

const TOKENS_PER_MILLION = 1_000_000;

/**
 * Resolves a per-token unit price from a BitRouter catalog `pricing` object.
 *
 * BitRouter exposes two shapes with DIFFERENT units:
 *  - legacy flat field (`prompt` / `completion`): USD **per token** (OpenRouter
 *    form) — used as-is;
 *  - structured field (`input_tokens.no_cache` / `output_tokens.text`): USD
 *    **per million tokens** — divided by 1e6 to normalize to per token.
 *
 * The catalog stores per-token unit prices, so the per-million form must be
 * converted or every cost is inflated ~1,000,000× (e.g. claude-sonnet at
 * input_tokens.no_cache=3 would bill $3/token instead of $0.000003/token).
 */
function resolveTokenUnitPrice(
  pricing: Record<string, unknown>,
  flatKey: "prompt" | "completion",
  group: "input_tokens" | "output_tokens",
  nestedKey: string,
): number | null {
  const flat = parseNumericPrice(pricing[flatKey]);
  if (flat != null) return flat;

  const perMillion = parseNumericPrice(nestedPrice(pricing, group, nestedKey));
  if (perMillion != null) return perMillion / TOKENS_PER_MILLION;

  return null;
}

export function buildBitRouterPreparedEntries(
  model: BitRouterCatalogModel,
): PreparedPricingEntry[] {
  const pricing = model.pricing ?? {};
  const provider = inferProviderFromCanonicalModel(model.id);
  const productFamily = inferBitRouterProductFamily(model);
  const fetchedAt = new Date();
  const staleAfter = new Date(fetchedAt.getTime() + EXTERNAL_CACHE_TTL_MS);
  const baseId = stripVersionedSnapshotSuffix(model.id);
  const sourceUrl = bitRouterModelsUrl();

  const buildEntry = (
    modelId: string,
    chargeType: "input" | "output",
    unitPrice: number,
    priority?: number,
  ): PreparedPricingEntry => ({
    billingSource: "bitrouter",
    provider,
    model: modelId,
    productFamily,
    chargeType,
    unit: "token",
    unitPrice,
    sourceKind: "bitrouter_catalog",
    sourceUrl,
    fetchedAt,
    staleAfter,
    ...(priority !== undefined ? { priority } : {}),
  });

  const entries: PreparedPricingEntry[] = [];
  const promptPrice = resolveTokenUnitPrice(pricing, "prompt", "input_tokens", "no_cache");
  if (promptPrice != null) {
    entries.push(buildEntry(model.id, "input", promptPrice));
    if (baseId !== null) {
      entries.push(buildEntry(baseId, "input", promptPrice, -1));
    }
  }

  const completionPrice = resolveTokenUnitPrice(pricing, "completion", "output_tokens", "text");
  if (completionPrice != null) {
    entries.push(buildEntry(model.id, "output", completionPrice));
    if (baseId !== null) {
      entries.push(buildEntry(baseId, "output", completionPrice, -1));
    }
  }

  return entries;
}

function buildForcedBitRouterPricingEntries(): PreparedPricingEntry[] {
  const fetchedAt = new Date();
  const staleAfter = new Date(fetchedAt.getTime() + EXTERNAL_CACHE_TTL_MS);

  return FORCED_BITROUTER_PRICING.flatMap(
    ({
      model,
      provider,
      productFamily,
      unit,
      inputUnitPrice,
      outputUnitPrice,
      sourceUrl,
      priority,
      billingSource,
      metadata,
    }) => [
      {
        billingSource: billingSource ?? ("bitrouter" as const),
        provider,
        model,
        productFamily,
        chargeType: "input" as const,
        unit,
        unitPrice: inputUnitPrice,
        sourceKind: "bitrouter_catalog",
        sourceUrl,
        fetchedAt,
        staleAfter,
        ...(priority !== undefined ? { priority } : {}),
        metadata,
      },
      {
        billingSource: billingSource ?? ("bitrouter" as const),
        provider,
        model,
        productFamily,
        chargeType: "output" as const,
        unit,
        unitPrice: outputUnitPrice,
        sourceKind: "bitrouter_catalog",
        sourceUrl,
        fetchedAt,
        staleAfter,
        ...(priority !== undefined ? { priority } : {}),
        metadata,
      },
    ],
  );
}

async function fetchBitRouterJson<T>(url: string): Promise<T> {
  const apiKey = getProviderKey("OPENROUTER_API_KEY");
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY environment variable is required");
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://eliza.cloud",
      "X-Title": "Eliza Cloud",
      "User-Agent": "ElizaCloudPricingBot/1.0",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Request failed for ${url}: ${response.status}`);
  }

  return (await response.json()) as T;
}

export async function fetchBitRouterCatalogEntries(): Promise<PreparedPricingEntry[]> {
  return await getCachedExternalEntries("bitrouter", async () => {
    const url = bitRouterModelsUrl();
    const payload = await fetchBitRouterJson<{
      data?: BitRouterCatalogModel[];
    }>(url);
    const models = Array.isArray(payload.data) ? payload.data : [];
    // OpenRouter fallback (low-priority -1) fills any language model BitRouter's
    // catalog does not price — a live BitRouter row or a forced row always wins.
    // Non-fatal: returns [] if OpenRouter is unreachable.
    const openRouterEntries = await fetchOpenRouterCatalogEntries();
    const entries = [
      ...models.flatMap((model) => buildBitRouterPreparedEntries(model)),
      ...buildForcedBitRouterPricingEntries(),
      ...openRouterEntries,
    ];
    if (entries.length === 0) {
      logger.warn("[AI Pricing] BitRouter catalog returned no priced models", {
        modelCount: models.length,
      });
    }
    return entries;
  });
}
