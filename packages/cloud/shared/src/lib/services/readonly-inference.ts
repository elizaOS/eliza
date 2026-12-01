import { createHash, randomUUID } from "node:crypto";
import { decodeJwt } from "jose";
import { z } from "zod";
import { ApiError } from "../api/cloud-worker-errors";
import { getErrorStatusCode } from "../api/errors";
import {
  inferenceStorePrefix as prefix,
  inferenceStoreClient as redis,
} from "../cache/readonly-inference-store";
import { consumeIsolateRateWindow } from "../middleware/rate-limit";
import { PLATFORM_MARKUP_MULTIPLIER } from "../pricing";
import { parseThinkingBudgetFromCharacterSettings } from "../providers/anthropic-thinking";
import {
  canonicalizeCerebrasModelId,
  resolvePooledDirectProviderForModel,
} from "../providers/language-model";
import { getCloudAwareEnv } from "../runtime/cloud-bindings";
import { logger } from "../utils/logger";
import { afterInferenceBody, inferenceBodyOpen } from "../utils/settle-off-response-path";
import {
  type AffiliateBillingAttribution,
  isAffiliateBillingAttribution,
} from "./affiliate-billing-attribution";
import { getAffiliatePayoutSourceId } from "./ai-billing";
import { cerebrasTokenTariff, standardOpenAITextTariff } from "./ai-pricing/providers/bitrouter";
import {
  loadRouterTextTerms,
  openRouterWireModel,
  type RouterTextTerms,
  routerTextTerms,
} from "./ai-pricing/providers/openrouter";
import type { PreparedPricingEntry } from "./ai-pricing/types";
import type { AppCreditReservationAccountingApp } from "./app-credits";
import { appCreditsService, totalInferenceChargeForApp } from "./app-credits";
import {
  assertInferenceAppAffiliateSupported,
  readMonetizedInferenceApp,
} from "./app-inference-admission";
import type { AppInferenceFundingActor } from "./app-inference-funding";
import { settleReadOnlyApplicationInference } from "./app-subscription-inference-admission";
import {
  BillingHoldActiveError,
  COST_BUFFER,
  InsufficientCreditsError,
  MIN_RESERVATION,
} from "./credits";
import { getCachedInferenceAffiliateAttribution } from "./inference-affiliate-cache";
import {
  isInferenceAuthContext,
  isInferenceSessionAuthContext,
  type ResolvedInferenceAuthContext,
} from "./inference-auth-cache";
import { extractApiKeyCredential, resolveInferenceAuthContext } from "./inference-auth-context";
import {
  type InferenceExposureDemand,
  type ProviderExposure,
  prepareInferenceExposure,
  takeInferenceExposure,
} from "./inference-exposure";
import { extractInferenceSessionCredential } from "./inference-session-auth-context";
import {
  AllowanceExhaustedError,
  admitOrganizationInference,
  type OrganizationInferenceAdmission,
  type OrganizationInferenceAdmissionParams,
} from "./organization-inference-admission";
import { subscriptionFundingService } from "./subscription-funding";
import { getTeamPoolRegistry, type SelectedPooledCredential } from "./team-credential-pool";
import type { SpeechFirstLine, SpeechFirstLineAudio } from "./tts-first-line-cache";
import { hashCloudCacheKey } from "./tts-first-line-cache";

type Lifetime = { waitUntil(task: Promise<unknown>): void };
type Status = 401 | 402 | 403 | 429 | 503;
type Denial = { kind: "denied"; status: Status; code: string; message: string };
type ApplicationPayer = {
  kind: "application";
  actor: AppInferenceFundingActor;
  availableUsd: number;
  expiresAt: number;
};
type Payer = ApplicationPayer | { kind: "organization" };
const agentProjection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("missing") }),
  z.object({ kind: z.literal("private") }),
  z.object({
    kind: z.literal("public"),
    id: z.string(),
    name: z.string(),
    user_id: z.string(),
    bio: z.union([z.string(), z.array(z.string())]),
    system: z.string().nullable(),
    settings: z.object({
      anthropicThinkingBudgetTokens: z.number().int().nonnegative().optional(),
    }),
  }),
]);
export type PublicInferenceAgent = Extract<z.infer<typeof agentProjection>, { kind: "public" }>;
export interface ReadonlyInferenceAuthority {
  ctx: ResolvedInferenceAuthContext;
  payer: Payer;
  app?: AppCreditReservationAccountingApp;
  affiliate?: AffiliateBillingAttribution;
  poolCredentialId?: string;
  agent?: z.infer<typeof agentProjection>;
  expiresAt?: number;
}
export interface ReadonlyInferenceScope {
  id: string;
  authorize(): Promise<ReadonlyInferenceAuthority>;
}
export type SpeechInferenceDimensions = {
  service: "tts" | "stt";
  priceModel?: string;
  firstLine?: SpeechFirstLine;
  elevenVoice?: { id: string; characters: number };
  prepareTranscriptionExposure?: () => Promise<ProviderExposure | undefined>;
};
export type ReadonlyInferenceDimensions =
  | SpeechInferenceDimensions
  | {
      service: "chat";
      input?: "text" | "tools" | "media" | "search";
      priceModel?: string;
      provider?: string;
      billingSource?: import("./ai-pricing-definitions").PricingBillingSource;
      requestedModel?: string;
      agent?: { id: string; protocol: "mcp" | "a2a" };
      appId?: string | null;
      affiliateCode?: string | null;
    };
type SpeechData = {
  price?: PreparedPricingEntry;
  firstLine?: SpeechFirstLineAudio | null;
  standardElevenRateMicros?: number;
};
export interface ReadonlyInferenceAccess extends ReadonlyInferenceAuthority {
  kind: "authorized";
  expiresAt: number;
  standingUntil: number;
  credentialDigest: string;
  lifetime: Lifetime;
  speech?: SpeechData;
  firstLineEligible?: boolean;
  pooledCredential?: SelectedPooledCredential & { organizationId: string };
  tokenRates?: { input: number; output: number };
  languageRoute?: ProviderExposure;
  ensureInferenceCurrent(): void;
}
export type ReadonlyInferenceDecision = ReadonlyInferenceAccess | Denial;

const standingLifetimeMs = 60_000;
const denied = (status: Status, code: string, message: string): Denial => ({
  kind: "denied",
  status,
  code,
  message,
});
const warming = () =>
  denied(503, "service_unavailable", "Inference authorization is warming. Retry shortly.");
const invalid = () => denied(401, "authentication_required", "Authentication required.");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const read = `
local value=redis.call('GET',KEYS[1])
if not value then return {} end
local ok,grant=pcall(cjson.decode,value)
if not ok or type(grant)~='table' or grant.kind~='authorized' then return {value} end
local price=false
local audio=false
local rate=ARGV[1]
if type(grant.poolCredentialId)=='string' then rate=ARGV[4] end
if rate~='' then price=redis.call('GET',KEYS[2]..rate) end
if ARGV[2]~='' then
  local owner='global'
  if ARGV[2]=='org' then
    if type(grant.ctx)~='table' or type(grant.ctx.orgId)~='string' then return {} end
    owner='org:'..grant.ctx.orgId
  end
  audio=redis.call('GET',KEYS[3]..owner..':'..ARGV[3])
end
local voice=false
if ARGV[5]=="1" then
  local observed=redis.call("GET",KEYS[4])
  if observed then voice={observed,redis.call("PTTL",KEYS[4])} end
end
return {value,price,audio,voice}
`;
const lock = `
if not redis.call('SET',KEYS[2],ARGV[1],'NX','EX',30) then return 0 end
if redis.call('TTL',KEYS[1])>60 then redis.call('EXPIRE',KEYS[1],60) end
return 1
`;
const publish = `
if redis.call('GET',KEYS[2])~=ARGV[1] then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3])
redis.call('DEL',KEYS[2])
return 1
`;

function unpack(value: unknown): unknown {
  return typeof value === "string" ? JSON.parse(value) : value;
}
function obj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isPayer(value: unknown): value is Payer {
  if (!obj(value)) return false;
  if (value.kind === "organization") return true;
  const actor = value.actor;
  return (
    value.kind === "application" &&
    typeof value.availableUsd === "number" &&
    Number.isFinite(value.availableUsd) &&
    value.availableUsd >= 0 &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt) &&
    value.expiresAt > 0 &&
    obj(actor) &&
    typeof actor.appId === "string" &&
    typeof actor.billingAccountId === "string" &&
    typeof actor.productFamilyKey === "string" &&
    (actor.environment === "test" || actor.environment === "live") &&
    typeof actor.actorUserId === "string" &&
    typeof actor.developerOrganizationId === "string"
  );
}
function isApp(value: unknown): value is AppCreditReservationAccountingApp {
  if (!obj(value) || typeof value.id !== "string" || value.monetization_enabled !== true)
    return false;
  return (
    [value.name, value.created_by_user_id, value.review_status].every(
      (field) => field === null || typeof field === "string",
    ) &&
    [
      value.inference_markup_percentage,
      value.platform_offset_amount,
      value.purchase_share_percentage,
    ].every(
      (field) =>
        field === null ||
        ((typeof field === "number" || typeof field === "string") &&
          Number.isFinite(Number(field))),
    )
  );
}

function speechPrice(value: unknown, service: "tts" | "stt"): PreparedPricingEntry | undefined {
  if (
    !obj(value) ||
    (value.billingSource !== "elevenlabs" && value.billingSource !== "seed") ||
    value.provider !== "elevenlabs" ||
    typeof value.model !== "string" ||
    value.productFamily !== service ||
    value.chargeType !== "generation" ||
    typeof value.unitPrice !== "number" ||
    !Number.isFinite(value.unitPrice) ||
    value.unitPrice <= 0 ||
    typeof value.sourceKind !== "string" ||
    typeof value.sourceUrl !== "string"
  )
    return;
  const unit = value.unit;
  if (
    unit !== "character" &&
    unit !== "second" &&
    unit !== "minute" &&
    unit !== "hour" &&
    unit !== "request"
  )
    return;
  if (
    (service === "tts" && unit !== "character" && unit !== "request") ||
    (service === "stt" && unit === "character")
  )
    return;
  const dimensions = value.dimensions;
  if (
    dimensions !== undefined &&
    (!obj(dimensions) ||
      Object.values(dimensions).some(
        (v) =>
          v !== null && typeof v !== "boolean" && typeof v !== "number" && typeof v !== "string",
      ))
  )
    return;
  return {
    billingSource: value.billingSource,
    provider: value.provider,
    model: value.model,
    unit,
    productFamily: service,
    chargeType: value.chargeType,
    unitPrice: value.unitPrice,
    sourceUrl: value.sourceUrl,
    sourceKind: value.sourceKind,
    dimensions: dimensions as PreparedPricingEntry["dimensions"],
  };
}

function poolFor(d: ReadonlyInferenceDimensions) {
  return d.service === "chat" && d.requestedModel
    ? resolvePooledDirectProviderForModel(d.requestedModel)
    : null;
}

let priorVoicePolicy: { raw?: string; rate?: number } | undefined;
function elevenVoiceTerms(d: ReadonlyInferenceDimensions) {
  if (
    d.service !== "tts" ||
    d.priceModel !== "elevenlabs/eleven_multilingual_v2" ||
    !d.elevenVoice ||
    !/^[a-zA-Z0-9]{1,64}$/.test(d.elevenVoice.id)
  )
    return;
  const env = getCloudAwareEnv();
  const apiKey = env.ELEVENLABS_API_KEY;
  if (!apiKey) return;
  const policy = env.PUBLIC_INFERENCE_EXPOSURE_LIMITS;
  if (!priorVoicePolicy || priorVoicePolicy.raw !== policy) {
    priorVoicePolicy = { raw: policy };
    try {
      const configured: unknown = JSON.parse(policy ?? "");
      if (
        obj(configured) &&
        obj(configured.unitPricesMicros) &&
        obj(configured.unitPricesMicros.elevenlabs)
      ) {
        const amount = configured.unitPricesMicros.elevenlabs.eleven_multilingual_v2;
        if (
          typeof amount === "number" &&
          Number.isSafeInteger(amount) &&
          amount >= 100 &&
          amount <= 1_000_000
        )
          priorVoicePolicy.rate = amount;
      }
    } catch {
      return;
    }
  }
  if (!priorVoicePolicy.rate) return;
  const id = d.elevenVoice.id;
  const key =
    prefix() + "eleven-voice:" + hash(JSON.stringify([apiKey, id, priorVoicePolicy.rate]));
  return {
    id,
    apiKey,
    key,
    rateMicros: priorVoicePolicy.rate,
    maximumUsd: (priorVoicePolicy.rate * d.elevenVoice.characters) / 1e6,
  };
}

function priceKey(d: ReadonlyInferenceDimensions, pooled = false): string {
  if (d.service === "chat")
    return d.priceModel && d.provider
      ? hash(
          JSON.stringify([
            "chat",
            d.priceModel,
            d.provider,
            pooled ? "gateway" : (d.billingSource ?? "gateway"),
          ]),
        )
      : "";
  return d.priceModel ? hash(JSON.stringify([d.service, d.priceModel])) : "";
}
function audioKey(first: SpeechFirstLine, orgId: string): string {
  return (
    prefix() +
    "audio:" +
    (first.scope === "global" ? "global" : "org:" + orgId) +
    ":" +
    hashCloudCacheKey(first.key)
  );
}
export async function publishSpeechFirstLine(
  first: SpeechFirstLine,
  orgId: string,
  audio: SpeechFirstLineAudio | null,
): Promise<void> {
  const key = audioKey(first, orgId);
  if (audio) await redis().set(key, JSON.stringify({ audio }), { ex: 86400 });
  else await redis().set(key, JSON.stringify({ audio: null }), { ex: 30, nx: true });
}

async function authoritative(
  req: Request,
  lifetime: Lifetime,
  scope?: ReadonlyInferenceScope,
): Promise<ReadonlyInferenceAuthority | Denial> {
  if (scope) return scope.authorize();
  const resolution = await resolveInferenceAuthContext(req, {
    executionCtx: lifetime,
    forceAuthoritative: true,
  });
  if (resolution.kind !== "authorized")
    return resolution.kind === "suspended" ||
      (resolution.kind === "rejected" && resolution.status === 403)
      ? denied(403, "access_denied", "Account is not eligible for inference.")
      : invalid();
  const { ctx } = resolution;
  const expiresAt =
    ctx.apiKeyId === null
      ? (inferenceSessionExpiresAt(req) ?? Date.now())
      : (ctx.apiKeyExpiresAt ?? undefined);
  return { ctx, payer: { kind: "organization" }, expiresAt };
}

async function refresh(
  req: Request,
  d: ReadonlyInferenceDimensions,
  key: string,
  lifetime: Lifetime,
  scope?: ReadonlyInferenceScope,
) {
  const store = redis();
  const id = randomUUID();
  const keys = [key, key + ":refresh"];
  const acquired = Boolean(await store.eval(lock, keys, [id]));
  let authority: ReadonlyInferenceAuthority | Denial;
  const checkedAt = Date.now();
  if (acquired) {
    try {
      authority = await authoritative(req, lifetime, scope);
    } catch (error) {
      const status = getErrorStatusCode(error);
      if (status !== 401 && status !== 402 && status !== 403) throw error;
      authority = denied(
        status,
        status === 401
          ? "authentication_required"
          : status === 403
            ? "access_denied"
            : "insufficient_credits",
        "Inference is unavailable for this account.",
      );
    }
  } else {
    const record = await store.get<ReadonlyInferenceAuthority | Denial>(key);
    if (!record || !("ctx" in record)) return;
    authority = record;
  }
  if ("ctx" in authority) {
    const { ctx, payer } = authority;
    if (!isInferenceAuthContext(ctx) && !isInferenceSessionAuthContext(ctx))
      throw new Error("Incomplete authoritative inference projection");
    if (d.service === "chat" && d.appId && !scope) {
      if ("appScopeId" in ctx && ctx.appScopeId && ctx.appScopeId !== d.appId) {
        if (acquired)
          await store.eval(publish, keys, [
            id,
            JSON.stringify(denied(403, "access_denied", "App scope is different.")),
            30,
          ]);
        return;
      }
      authority.app = await readMonetizedInferenceApp(d.appId);
    }
    if (d.service === "chat") {
      if (acquired && d.agent) {
        const { charactersService } = await import("./characters");
        const character = await charactersService.getByIdForAccessCheck(d.agent.id);
        authority.agent = !character
          ? { kind: "missing" }
          : !character.is_public ||
              !character[d.agent.protocol === "mcp" ? "mcp_enabled" : "a2a_enabled"]
            ? { kind: "private" }
            : {
                kind: "public",
                id: character.id,
                name: character.name,
                user_id: character.user_id,
                bio: character.bio,
                system: character.system,
                settings: {
                  anthropicThinkingBudgetTokens: parseThinkingBudgetFromCharacterSettings(
                    character.settings,
                  ),
                },
              };
      }
      if (d.affiliateCode)
        authority.affiliate =
          (await getCachedInferenceAffiliateAttribution({
            affiliateCode: d.affiliateCode,
            organizationId: ctx.orgId,
            userId: ctx.userId,
            executionCtx: lifetime,
          })) ?? undefined;
      const providerId = poolFor(d);
      if (providerId) {
        const selected = await getTeamPoolRegistry().refreshInferenceSelection({
          organizationId: ctx.orgId,
          providerId,
          sessionKey: ctx.apiKeyId ?? ctx.userId,
        });
        if (selected) authority.poolCredentialId = selected.credentialId;
        else delete authority.poolCredentialId;
      }
    }
    const pooled = Boolean(authority.poolCredentialId);
    const routerTerms =
      !pooled &&
      d.service === "chat" &&
      d.billingSource === "bitrouter" &&
      (d.input === "text" || d.input === "tools") &&
      d.requestedModel
        ? loadRouterTextTerms(d.requestedModel)
        : undefined;
    const hydratePrice = async () => {
      const price = priceKey(d, pooled);
      if (!price) return;
      let observed;
      if (d.service === "chat" && d.priceModel && d.provider) {
        const { calculateCost } = await import("../pricing");
        const args = [d.priceModel, d.provider] as const;
        const source = pooled ? "gateway" : (d.billingSource ?? "gateway");
        const unit = 1_000_000;
        const priced = await calculateCost(...args, unit, unit, source);
        observed = {
          input: priced.inputCost / unit,
          output: priced.outputCost / unit,
          router: await routerTerms,
        };
      } else if (d.service !== "chat" && d.priceModel) {
        const { loadSpeechInferencePrice } = await import("./ai-pricing/lookup");
        observed = {
          lookupModel: d.priceModel,
          entry: await loadSpeechInferencePrice(d.service, d.priceModel),
        };
      }
      if (observed)
        await store.set(prefix() + "price:" + price, JSON.stringify(observed), { ex: 3600 });
    };
    const hydrateAudio = async () => {
      if (d.service !== "chat" && d.firstLine) {
        const { loadSpeechFirstLine } = await import("./tts-first-line-cache");
        const first = await loadSpeechFirstLine(d.firstLine, ctx.orgId);
        await publishSpeechFirstLine(d.firstLine, ctx.orgId, first);
      }
    };
    const terms = elevenVoiceTerms(d);
    const hydrateVoice = async () => {
      if (!terms) return;
      const known = await store.get(terms.key);
      if (known === "standard" || known === "unverified") return known;
      const keys = [terms.key, terms.key + ":refresh"];
      if (!(await store.eval(lock, keys, [id]))) return;
      const started = Date.now();
      const { getElevenLabsService } = await import("./elevenlabs");
      const voice = await getElevenLabsService({ ELEVENLABS_API_KEY: terms.apiKey }).getVoiceById(
        terms.id,
        { maxRetries: 0, timeoutInSeconds: 5 },
      );
      const category = voice.category;
      const standard =
        voice.voiceId === terms.id &&
        !voice.sharing?.rate &&
        !voice.sharing?.fiatRate &&
        !voice.sharing?.financialRewardsEnabled &&
        (category === "premade" ||
          category === "generated" ||
          category === "cloned" ||
          (category === "professional" &&
            voice.isOwner === true &&
            (!voice.sharing || voice.sharing.status === "disabled")));
      const result = standard ? "standard" : "unverified";
      const seconds = Math.floor((started + standingLifetimeMs - Date.now()) / 1000);
      if (seconds < 1 || !(await store.eval(publish, keys, [id, result, seconds]))) return;
      return result;
    };
    const voice = hydrateVoice();
    const assets = Promise.allSettled([hydratePrice(), hydrateAudio(), voice]);
    if (!acquired) {
      await assets;
      return;
    }
    const periodExpiry =
      ctx.admission?.subscriptionFunded && ctx.admission.authority.effectiveUntil
        ? Date.parse(ctx.admission.authority.effectiveUntil)
        : Number.MAX_SAFE_INTEGER;
    const expiresAt = Math.min(
      periodExpiry,
      authority.expiresAt ?? Number.MAX_SAFE_INTEGER,
      payer.kind === "application" ? payer.expiresAt : Number.MAX_SAFE_INTEGER,
    );
    if (expiresAt > Date.now()) {
      const published = await store.eval(publish, keys, [
        id,
        JSON.stringify({ kind: "authorized", ...authority, expiresAt, checkedAt }),
        Math.max(
          1,
          Math.ceil((Math.min(expiresAt, checkedAt + standingLifetimeMs) - Date.now()) / 1000),
        ),
      ]);
      if (published && d.service === "chat" && !pooled) {
        await prepareReadonlyLanguageCapacity(
          {
            ctx,
            payer,
            standingUntil: Math.min(expiresAt, checkedAt + standingLifetimeMs),
            credentialDigest: key.slice(key.lastIndexOf(":") + 1),
          },
          d,
          await routerTerms,
        );
      }
      if (published && d.service !== "chat" && ctx.admission && !ctx.admission.billingHold) {
        const available = availableFunding({ ctx, payer });
        if (available && available > 0) {
          const cost =
            terms && (await voice.catch(() => undefined)) === "standard"
              ? { provider: "elevenlabs", maximumUsd: terms.maximumUsd, uniqueSettlement: false }
              : await d.prepareTranscriptionExposure?.();
          if (cost)
            await prepareInferenceExposure(
              exposureDemand(
                {
                  ctx,
                  payer,
                  speech: {},
                  standingUntil: Math.min(expiresAt, checkedAt + standingLifetimeMs),
                  credentialDigest: key.slice(key.lastIndexOf(":") + 1),
                },
                cost,
                available,
              ),
            );
        }
      }
      await assets;
      return;
    }
    await assets;
    authority = invalid();
  }
  await store.eval(publish, keys, [id, JSON.stringify(authority), 30]);
}

/** Intrinsic deadline only; callers authenticate the token before trusting its claims. */
export function inferenceSessionExpiresAt(request: Request): number | undefined {
  const session = extractInferenceSessionCredential(request);
  if (!session) return;
  try {
    const exp = decodeJwt(session).exp;
    return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export function hasInferenceCredential(request: Request): boolean {
  return Boolean(extractApiKeyCredential(request) || extractInferenceSessionCredential(request));
}

export async function readOnlyInference(
  req: Request,
  d: ReadonlyInferenceDimensions,
  lifetime: Lifetime,
  scope?: ReadonlyInferenceScope,
): Promise<ReadonlyInferenceDecision> {
  const keyCredential = extractApiKeyCredential(req);
  const session = keyCredential ? null : extractInferenceSessionCredential(req);
  if (!keyCredential && !session && !scope) return invalid();
  const key =
    prefix() +
    "credential:" +
    hash(
      JSON.stringify([
        scope?.id ?? "",
        keyCredential ?? session ?? "",
        d.service === "chat" ? (d.appId ?? "") : "",
        d.service === "chat" ? (d.affiliateCode ?? "") : "",
        poolFor(d) ?? "",
        ...(d.service === "chat" && d.agent ? [d.agent.protocol, d.agent.id] : []),
      ]),
    );
  const first = d.service === "chat" ? undefined : d.firstLine;
  const voiceTerms = elevenVoiceTerms(d);
  const request = new Request(req.url, { headers: req.headers });
  afterInferenceBody(lifetime, async () => {
    try {
      await refresh(request, d, key, lifetime, scope);
    } catch (error) {
      logger.warn("[Inference] Background validity refresh unavailable", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  });
  try {
    const readAt = Date.now();
    const result = await redis().evalRo(
      read,
      [key, prefix() + "price:", prefix() + "audio:", voiceTerms?.key ?? key],
      [
        priceKey(d),
        first?.scope ?? "",
        first ? hashCloudCacheKey(first.key) : "",
        priceKey(d, true),
        voiceTerms ? "1" : "",
      ],
    );
    if (!Array.isArray(result) || !result[0]) return warming();
    const record = unpack(result[0]);
    if (!obj(record)) return warming();
    if (
      record.kind === "denied" &&
      [401, 402, 403].includes(Number(record.status)) &&
      typeof record.code === "string" &&
      typeof record.message === "string"
    )
      return denied(Number(record.status) as Status, record.code, record.message);
    const { ctx, payer, expiresAt, checkedAt } = record;
    if (
      record.kind !== "authorized" ||
      (!isInferenceAuthContext(ctx) && !isInferenceSessionAuthContext(ctx)) ||
      !isPayer(payer) ||
      (record.app !== undefined && !isApp(record.app)) ||
      (record.affiliate !== undefined && !isAffiliateBillingAttribution(record.affiliate)) ||
      typeof expiresAt !== "number" ||
      !Number.isFinite(expiresAt)
    )
      return warming();
    const now = Date.now();
    if (expiresAt <= now) return invalid();
    if (
      typeof checkedAt !== "number" ||
      !Number.isSafeInteger(checkedAt) ||
      checkedAt > now ||
      now - checkedAt >= standingLifetimeMs
    )
      return warming();
    const access: ReadonlyInferenceAccess = {
      kind: "authorized",
      ctx,
      payer,
      expiresAt,
      standingUntil: Math.min(expiresAt, checkedAt + standingLifetimeMs),
      credentialDigest: key.slice(key.lastIndexOf(":") + 1),
      lifetime,
      ...(isApp(record.app) ? { app: record.app } : {}),
      ...(isAffiliateBillingAttribution(record.affiliate) ? { affiliate: record.affiliate } : {}),
      ensureInferenceCurrent() {
        const now = Date.now();
        if (now >= expiresAt)
          throw new ApiError(401, "authentication_required", "Inference credential expired.");
        if (now < checkedAt || now >= access.standingUntil)
          throw new ApiError(
            503,
            "service_unavailable",
            "Inference authorization requires refresh.",
          );
      },
    };
    const price = unpack(result[1]);
    if (d.service === "chat") {
      if (d.agent) {
        const character = agentProjection.safeParse(record.agent);
        if (
          !character.success ||
          (character.data.kind === "public" && character.data.id !== d.agent.id)
        )
          return warming();
        access.agent = character.data;
      }
      if (typeof record.poolCredentialId === "string") {
        const providerId = poolFor(d);
        if (!providerId) return warming();
        const selected = getTeamPoolRegistry().currentSelection({
          organizationId: ctx.orgId,
          providerId,
          sessionKey: ctx.apiKeyId ?? ctx.userId,
        });
        if (!selected || selected.credentialId !== record.poolCredentialId) return warming();
        access.pooledCredential = { ...selected, organizationId: ctx.orgId };
      }
      if (
        !obj(price) ||
        typeof price.input !== "number" ||
        typeof price.output !== "number" ||
        !Number.isFinite(price.input) ||
        !Number.isFinite(price.output) ||
        price.input <= 0 ||
        price.output <= 0
      )
        return warming();
      access.tokenRates = { input: price.input, output: price.output };
      if (!access.pooledCredential) {
        const terms = price.router ? routerTextTerms.safeParse(price.router) : undefined;
        access.languageRoute = languageExposure(d, terms?.success ? terms.data : undefined);
      }
    } else {
      const speech: SpeechData = {};
      const observed = result[3];
      if (
        voiceTerms &&
        Array.isArray(observed) &&
        (observed[0] === "standard" || observed[0] === '"standard"') &&
        typeof observed[1] === "number" &&
        observed[1] > 0 &&
        observed[1] <= standingLifetimeMs
      ) {
        speech.standardElevenRateMicros = voiceTerms.rateMicros;
        access.standingUntil = Math.min(access.standingUntil, readAt + observed[1]);
      }
      if (obj(price) && price.lookupModel === d.priceModel)
        speech.price = speechPrice(price.entry, d.service);
      const firstRead = unpack(result[2]);
      if (obj(firstRead)) {
        if (firstRead.audio === null) speech.firstLine = null;
        else if (
          obj(firstRead.audio) &&
          typeof firstRead.audio.bytesBase64 === "string" &&
          firstRead.audio.bytesBase64.length > 0 &&
          firstRead.audio.bytesBase64.length <= Math.ceil((256 * 1024) / 3) * 4 &&
          typeof firstRead.audio.contentType === "string"
        )
          speech.firstLine = {
            bytesBase64: firstRead.audio.bytesBase64,
            contentType: firstRead.audio.contentType,
          };
      }
      access.speech = speech;
      access.firstLineEligible = Boolean(first);
    }
    const rateType = d.service === "chat" && !d.agent ? "completions" : "standard";
    const limits = ctx.admission?.rateLimits;
    if (!limits) return warming();
    const refusal = consumeIsolateRateWindow(
      ctx.orgId,
      rateType,
      rateType === "completions" ? limits.completionsRpm : limits.standardRpm,
      ctx.apiKeyId && "apiKeyRateLimit" in ctx && ctx.apiKeyRateLimit !== undefined
        ? { id: ctx.apiKeyId, maxRequests: ctx.apiKeyRateLimit }
        : null,
    );
    if (refusal) return denied(429, "rate_limit_exceeded", "Inference rate limit exceeded.");
    return access;
  } catch {
    return warming();
  }
}

export function readonlyTokenCost(
  access: ReadonlyInferenceAccess,
  inputTokens: number,
  outputTokens: number,
): number {
  if (!access.tokenRates)
    throw new ApiError(503, "service_unavailable", "Token prices are warming.");
  return access.tokenRates.input * inputTokens + access.tokenRates.output * outputTokens;
}

function languageExposure(
  d: Extract<ReadonlyInferenceDimensions, { service: "chat" }>,
  terms?: RouterTextTerms,
): ProviderExposure {
  const provider = d.billingSource === "bitrouter" ? "openrouter" : (d.billingSource ?? "gateway");
  const model = d.requestedModel ?? d.priceModel;
  const router =
    provider === "openrouter" &&
    model &&
    (d.input === "text" || d.input === "tools") &&
    terms &&
    terms.validUntil > Date.now() &&
    terms.model === openRouterWireModel(model)
      ? terms
      : undefined;
  const direct =
    provider === "openai" && model && (d.input === "text" || d.input === "tools")
      ? standardOpenAITextTariff(model)
      : undefined;
  const maximumUsd =
    provider === "cerebras" && model && d.input !== "search"
      ? cerebrasTokenTariff(canonicalizeCerebrasModelId(model))?.maximumRequestUsd
      : direct
        ? (direct.context * direct.input + direct.maxOutput * direct.output) / 1_000_000
        : router?.maximumUsd;
  return {
    provider,
    router,
    rateClass: d.agent ? "standard" : "completions",
    ...(maximumUsd
      ? { maximumUsd }
      : { operation: JSON.stringify(["chat", model, d.input ?? "media"]) }),
    uniqueSettlement: true,
  };
}

type FundingStanding = Pick<
  ReadonlyInferenceAccess,
  "ctx" | "payer" | "standingUntil" | "credentialDigest" | "speech"
>;

function exposureDemand(
  access: FundingStanding,
  cost: ProviderExposure,
  availableUsd?: number,
): InferenceExposureDemand {
  const snapshot = access.ctx.admission;
  if (!snapshot) throw new ApiError(503, "service_unavailable", "Inference standing is warming.");
  const rateClass = cost.rateClass ?? "standard";
  return {
    owner: access.ctx.orgId,
    payer:
      availableUsd === undefined
        ? "sponsored:" + access.ctx.orgId
        : access.payer.kind === "application"
          ? access.payer.actor.billingAccountId
          : access.ctx.orgId,
    provider: cost.provider,
    ...(cost.maximumUsd !== undefined
      ? {
          maximumMicros: Math.ceil(cost.maximumUsd * 1e6),
        }
      : { operation: cost.operation }),
    payerAvailableMicros:
      availableUsd === undefined
        ? 1_000_000_000_000
        : Math.min(1_000_000_000_000, Math.floor(availableUsd * 1e6)),
    rateClass,
    accountRpm:
      rateClass === "standard"
        ? snapshot.rateLimits.standardRpm
        : snapshot.rateLimits.completionsRpm,
    credential: access.ctx.apiKeyId ?? access.credentialDigest,
    credentialRpm:
      access.ctx.apiKeyId && "apiKeyRateLimit" in access.ctx
        ? access.ctx.apiKeyRateLimit
        : undefined,
    validUntil: access.standingUntil,
  };
}

export function takeReadonlyExposure(
  access: ReadonlyInferenceAccess,
  cost: ProviderExposure,
  availableUsd?: number,
) {
  access.ensureInferenceCurrent();
  return takeInferenceExposure(exposureDemand(access, cost, availableUsd), access.lifetime);
}

function availableFunding({ ctx, payer }: Pick<ReadonlyInferenceAuthority, "ctx" | "payer">) {
  const snapshot = ctx.admission;
  return payer.kind === "application"
    ? payer.availableUsd
    : snapshot?.subscriptionFunded
      ? snapshot.funding?.balanceUsd
      : snapshot?.balance.balanceUsd;
}

export async function prepareReadonlyLanguageCapacity(
  standing: FundingStanding,
  route: Extract<ReadonlyInferenceDimensions, { service: "chat" }>,
  terms?: RouterTextTerms,
) {
  const available = availableFunding(standing);
  if (!standing.ctx.admission || standing.ctx.admission.billingHold || !available || available <= 0)
    return;
  await prepareInferenceExposure(
    exposureDemand(standing, languageExposure(route, terms), available),
  );
}

export function admitReadonlyInference(
  access: ReadonlyInferenceAccess,
  params: OrganizationInferenceAdmissionParams & {
    logicalOperationId?: string;
    requestDigest?: () => string;
    additionalQuoteUsd?: number;
    providerExposure?: ProviderExposure;
  },
): OrganizationInferenceAdmission {
  access.ensureInferenceCurrent();
  const snapshot = access.ctx.admission;
  if (!snapshot || snapshot.billingHold === undefined)
    throw new ApiError(503, "service_unavailable", "Account funding is warming.");
  const privatelyFunded = Boolean(
    access.pooledCredential && !access.app && access.payer.kind === "organization",
  );
  if (snapshot.billingHold && !privatelyFunded)
    throw new BillingHoldActiveError(access.ctx.orgId, "0.000000");
  if (access.app) assertInferenceAppAffiliateSupported(access.app.id, params.affiliateCode);
  const quoted =
    (params.flatCost?.totalCost ??
      readonlyTokenCost(access, params.estimatedInputTokens, params.estimatedOutputTokens)) +
    (params.additionalQuoteUsd ?? 0);
  const marked = quoted * (1 + (access.affiliate?.markupPercent ?? 0));
  const estimate = access.app
    ? totalInferenceChargeForApp(access.app, quoted)
    : params.affiliateCode && !params.flatCost
      ? Math.max(marked * COST_BUFFER, MIN_RESERVATION)
      : marked;
  const available = availableFunding(access);
  if (available === undefined)
    throw new ApiError(503, "service_unavailable", "Funding information is warming.");
  if (!privatelyFunded && available < estimate) {
    if (access.speech && access.speech.firstLine === undefined && access.firstLineEligible)
      throw new ApiError(503, "service_unavailable", "Speech cache is warming.");
    if (snapshot.subscriptionFunded)
      throw new AllowanceExhaustedError(
        estimate,
        available,
        snapshot.authority.effectiveUntil ?? null,
      );
    throw new InsufficientCreditsError(estimate, available);
  }
  let measuredSupplierUsd: number | undefined;
  const funding = params.providerExposure ?? access.languageRoute;
  const exposure = funding && takeReadonlyExposure(access, funding, available);
  const capture = async (actual: number) => {
    if (!Number.isFinite(actual) || actual < 0) throw new Error("Invalid actual inference cost");
    if (actual === 0) return null;
    if (access.payer.kind === "application") {
      if (!params.logicalOperationId || !params.requestDigest)
        throw new Error("Application operation identity required");
      return settleReadOnlyApplicationInference({
        actor: access.payer.actor,
        logicalOperationId: params.logicalOperationId,
        requestDigest: params.requestDigest(),
        actualCost: actual,
      });
    }
    if (access.app) {
      const result = await appCreditsService.deductCredits({
        appId: access.app.id,
        app: access.app,
        userId: access.ctx.userId,
        organizationId: access.ctx.orgId,
        baseCost: actual,
        description: params.context.description ?? "Inference",
        metadata: params.context.metadata,
        idempotencyKey: params.logicalOperationId ?? params.context.requestId,
        retainChargeOnPostDebitFailure: true,
      });
      if (!result.success) throw new Error("App inference debit unavailable");
      return null;
    }
    if (access.pooledCredential) return null;
    const totalCost = actual / (1 + (access.affiliate?.markupPercent ?? 0));
    const baseTotalCost = totalCost / PLATFORM_MARKUP_MULTIPLIER;
    const prepared = await admitOrganizationInference({
      ...params,
      atomicProviderBoundary: true,
      commitLeaseAtDispatch: false,
      flatCost: { totalCost, baseTotalCost, platformMarkup: totalCost - baseTotalCost },
    });
    await prepared.markProviderDispatched?.();
    return prepared.settle(actual);
  };
  const account = async (actual: number) => {
    let collectedUsd = 0;
    let settlementId: string | undefined;
    try {
      const receipt = await capture(actual);
      if (
        funding?.uniqueSettlement &&
        (!params.logicalOperationId || params.logicalOperationId === params.context.requestId) &&
        access.payer.kind === "organization" &&
        !access.app &&
        !access.affiliate &&
        receipt &&
        "collectedAmount" in receipt
      ) {
        const ids = receipt.settlementTransactionIds;
        if (ids?.length && ids.every((id) => z.uuid().safeParse(id).success)) {
          settlementId = receipt.reservationTransactionId ?? ids[0];
          const mode = receipt.terminalReceipt?.mode;
          if (mode === "durable_object_debit") {
            collectedUsd = receipt.collectedAmount ?? 0;
          } else {
            const paid = await subscriptionFundingService.paidInferenceSettlement(
              access.ctx.orgId,
              ids,
            );
            collectedUsd =
              paid ??
              (mode === "synchronous_reservation" && !snapshot.subscriptionFunded
                ? (receipt.collectedAmount ?? 0)
                : 0);
          }
        }
      }
      return receipt;
    } finally {
      const providerUsd = funding?.actualProviderUsd?.() ?? measuredSupplierUsd;
      await exposure?.close(
        providerUsd === undefined
          ? { kind: "unknown" }
          : { kind: "confirmed", providerUsd, collectedUsd, settlementId },
      );
    }
  };
  let terminal: ReturnType<typeof capture> | undefined;
  const settle = (actual: number) => {
    const lifetime = access.lifetime;
    if (lifetime && inferenceBodyOpen(lifetime)) {
      if (!terminal) {
        const settlement = Promise.withResolvers<Awaited<ReturnType<typeof capture>>>();
        terminal = settlement.promise;
        afterInferenceBody(lifetime, () => {
          account(actual).then(settlement.resolve, settlement.reject);
          return settlement.promise;
        });
      }
      return Promise.resolve(null);
    }
    return (terminal ??= account(actual));
  };
  return {
    mode: "postpaid_cached",
    settle,
    settleUnknown: () => settle(access.app ? quoted : marked),
    reservation: {
      routerTerms: funding?.router,
      recordSupplierUsage(raw) {
        if (!access.languageRoute || !obj(raw)) return;
        if (
          funding?.provider === "openrouter" &&
          typeof raw.cost === "number" &&
          Number.isFinite(raw.cost) &&
          raw.cost >= 0
        ) {
          measuredSupplierUsd = raw.cost;
        } else if (funding?.provider === "openai") {
          const tariff = standardOpenAITextTariff(params.context.model);
          const input = raw.input_tokens ?? raw.prompt_tokens,
            output = raw.output_tokens ?? raw.completion_tokens;
          const details = raw.input_tokens_details ?? raw.prompt_tokens_details;
          const cached = obj(details) ? (details.cached_tokens ?? 0) : 0;
          if (
            tariff &&
            typeof input === "number" &&
            typeof output === "number" &&
            typeof cached === "number" &&
            [input, output, cached].every((value) => Number.isSafeInteger(value) && value >= 0) &&
            cached <= input &&
            raw.total_tokens === input + output
          ) {
            measuredSupplierUsd =
              ((input - cached) * tariff.input + cached * tariff.cached + output * tariff.output) /
              1e6;
          }
        } else if (funding?.provider === "cerebras") {
          const tariff = cerebrasTokenTariff(canonicalizeCerebrasModelId(params.context.model));
          const input = raw.prompt_tokens,
            output = raw.completion_tokens;
          if (
            tariff &&
            typeof input === "number" &&
            Number.isSafeInteger(input) &&
            input >= 0 &&
            typeof output === "number" &&
            Number.isSafeInteger(output) &&
            output >= 0 &&
            raw.total_tokens === input + output
          ) {
            measuredSupplierUsd = input * tariff.inputUnitPrice + output * tariff.outputUnitPrice;
          }
        }
      },
      reservedAmount: estimate,
      reservationTransactionId: null,
      reconcile: async (actual) => (await settle(actual)) ?? undefined,
      ...(access.affiliate
        ? {
            affiliateAttribution: access.affiliate,
            affiliatePayoutSourceId: getAffiliatePayoutSourceId(params.context),
          }
        : {}),
    },
    affiliateAttribution: access.affiliate,
    markProviderDispatched: async () => {
      access.ensureInferenceCurrent();
      exposure?.beforeStart();
    },
  };
}
