import {
  CLOUDFLARE_TTS_MAX_CHARACTERS,
  CloudflareSpeechError,
  synthesizeCloudflareAudio,
} from "@elizaos/cloud-shared/lib/providers/cloudflare-speech";
import { deferredCredentialAdmissionGuard } from "@elizaos/cloud-shared/lib/services/deferred-credential-admission-guard";
import { DEFAULT_ELEVENLABS_VOICE_ID } from "@elizaos/host/protocol";

/** Handles authenticated cloud text-to-speech generation, safety checks, and billing. */

import { ApiError } from "@elizaos/cloud-shared/lib/api/cloud-worker-errors";
import { CUSTOM_VOICE_TTS_MARKUP } from "@elizaos/cloud-shared/lib/pricing-constants";
import {
  type BillingContext,
  billFlatUsage,
} from "@elizaos/cloud-shared/lib/services/ai-billing";
import {
  calculateTTSCostFromCatalog,
  speechCostFromEntry,
} from "@elizaos/cloud-shared/lib/services/ai-pricing";
import { CARTESIA_SONIC_MODEL_ID } from "@elizaos/cloud-shared/lib/services/cartesia-sonic-tts";
import {
  type CreditReservation,
  InsufficientCreditsError,
} from "@elizaos/cloud-shared/lib/services/credits";
import { inferenceFundingRefusal } from "@elizaos/cloud-shared/lib/services/inference-funding-refusal";
import {
  elevenLabsSdkErrorStatus,
  isKnownUnacceptedProviderStatus,
} from "@elizaos/cloud-shared/lib/services/inference-provider-outcome";
import { drainPcm16ToWav } from "@elizaos/cloud-shared/lib/services/pcm16-wav";
import { settlementDigest } from "@elizaos/cloud-shared/lib/services/settlement-digest";
import { recordCustomVoiceUsage } from "@elizaos/cloud-shared/lib/services/tts-custom-voice-usage";
import {
  fingerprintCloudVoiceSettings,
  getCloudFirstLineCacheService,
  loadSpeechFirstLine,
  type SpeechFirstLine,
  type SpeechFirstLineAudio,
  scopedSpeechFirstLine,
  shouldBypassCloudFirstLineCache,
} from "@elizaos/cloud-shared/lib/services/tts-first-line-cache";
import {
  hasTtsSynthesisOptions,
  TtsSynthesisOptions,
} from "@elizaos/cloud-shared/lib/services/tts-synthesis-options";
import { usageService } from "@elizaos/cloud-shared/lib/services/usage";
import { decodeRequestJson } from "@elizaos/cloud-shared/lib/utils/json-parsing";
import { logger } from "@elizaos/cloud-shared/lib/utils/logger";
import { settleOffResponsePath } from "@elizaos/cloud-shared/lib/utils/settle-off-response-path";
import type {
  AppContext,
  AppEnv,
} from "@elizaos/cloud-shared/types/cloud-worker-env";
import { FIRST_SENTENCE_SNIP_VERSION, firstSentenceSnip } from "@elizaos/voice";
import { Hono } from "hono";
import { z } from "zod";
import {
  admitFlatGenerativeOperation,
  startSponsoredSpeech,
  asGenerativeCacheApiError,
  getGenerativeExecutionContext,
  serveGenerativeInference,
  getGenerativePricingCacheOptions,
  requireGenerativeRouteCaller,
  timeSpeechPhase,
} from "../../../src/lib/generative-route-auth";
import {
  CartesiaRestTtsError,
  synthesizeCartesiaBytes,
  synthesizeCartesiaWav,
} from "./cartesia-synthesis";
import {
  buildKokoroCacheKey,
  isKokoroFirstLineCacheEnabled,
} from "./kokoro-first-line-cache";
import {
  LEGACY_DEFAULT_ELEVENLABS_VOICE_ID,
  resolveCartesiaVoiceId,
  selectTtsProvider,
  type TtsProvider,
  type TtsProviderSelection,
} from "./provider-selection";

/**
 * Voice TTS API (v1)
 *
 * POST /api/v1/voice/tts
 * Converts text to speech using the voice synthesis service.
 * Supports both session and API key authentication.
 *
 * WHY THIS EXISTS:
 * ----------------
 * 1. PROVIDER AGNOSTIC: Uses generic `/api/v1/voice/` path instead of provider-specific
 *    paths like `/api/elevenlabs/`. This allows switching voice providers without
 *    breaking client integrations. The underlying ElevenLabs implementation is hidden.
 *
 * 2. API KEY SUPPORT: Enables developers and AI agents to generate speech programmatically.
 *    Voice-enabled applications (chatbots, accessibility tools, content creation) need
 *    server-side TTS without browser sessions.
 *
 * 3. AUTONOMOUS AGENTS: AI agents can speak autonomously - generating audio responses,
 *    creating podcasts, or handling voice interactions without human intervention.
 *
 * BACKWARDS COMPATIBILITY:
 * The legacy `/api/elevenlabs/tts` endpoint remains active for existing integrations.
 */
/**
 * Default ElevenLabs output format. Must stay in sync with the ElevenLabs
 * service so cached bytes match what fresh synthesis returns.
 */
const DEFAULT_OUTPUT_FORMAT = "mp3_44100_128";
/**
 * Resolve a stable `voiceRevision` token for the ElevenLabs path. The real
 * impl could query `client.voices.get(voiceId).voice_settings` and hash it;
 * for the v1 cache we pin a static revision per voice/format and let a future
 * voice-settings change bump it manually.
 */
function resolveElevenLabsVoiceRevision(
  voiceId: string,
  modelId: string,
): string {
  return `elevenlabs:${voiceId}:${modelId}:${DEFAULT_OUTPUT_FORMAT}`;
}
const MAX_TEXT_LENGTH = 5000;
const TtsBody = TtsSynthesisOptions.extend({
  text: z.string(),
  withTimestamps: z.boolean().optional(),
  voiceId: z.string().optional(),
  modelId: z.string().optional(),
  // Optional container format. Default (unset) = MP3, unchanged for every
  // existing caller. `"wav"` returns PCM16 WAV for clients whose audio stack has
  // no MP3 decoder (e.g. the Light Phone III / LightOS WebView), which need an
  // uncompressed container that decodes without a codec.
  format: z.enum(["mp3", "wav"]).optional(),
});
interface TtsTimings {
  authMs?: number;
  admissionMs?: number;
  synthesisMs?: number;
}
function buildTtsObservabilityHeaders(
  provider: TtsProvider,
  timings: TtsTimings,
): Record<string, string> {
  const serverTiming = [
    timings.authMs !== undefined ? `auth;dur=${timings.authMs}` : null,
    timings.admissionMs !== undefined
      ? `admission;dur=${timings.admissionMs}`
      : null,
    timings.synthesisMs !== undefined
      ? `synthesis;dur=${timings.synthesisMs}`
      : null,
  ].filter((entry): entry is string => entry !== null);
  return {
    "X-Eliza-TTS-Provider": provider,
    ...(serverTiming.length > 0
      ? { "Server-Timing": serverTiming.join(", ") }
      : {}),
  };
}
/** ElevenLabs PCM sample rate we request for the WAV path (Hz). */
const WAV_PCM_SAMPLE_RATE = 24000;
const MAX_WAV_PCM_BYTES = 16 * 1024 * 1024;
/**
 * PCM byte cap for a Cartesia synthesis. The synthesis buffers frames + a
 * merged copy + the WAV in Worker memory, so the cap must reflect the real
 * ceiling, not a generic 64 MiB: MAX_TEXT_LENGTH (5000 chars) synthesizes to
 * roughly 3-5 minutes of 24 kHz 16-bit mono ≈ 9-14 MiB. 16 MiB covers that
 * with headroom; anything larger indicates a runaway stream and falls back to
 * ElevenLabs (the synthesis throws rather than truncating).
 */
const MAX_CARTESIA_PCM_BYTES = 16 * 1024 * 1024;
const MAX_FIRST_LINE_CACHE_CAPTURE_BYTES = 256 * 1024;

function prepareSynthesis(
  body: z.infer<typeof TtsBody>,
  selection: Extract<TtsProviderSelection, { ok: true }>,
  env: AppEnv["Bindings"],
) {
  const isCustomVoice =
    selection.provider === "elevenlabs" &&
    selection.fallbackReason === "custom-or-elevenlabs-voice";
  const operatorElevenLabsVoiceId =
    selection.provider === "elevenlabs" && !isCustomVoice
      ? (env.ELEVENLABS_VOICE_ID ?? process.env.ELEVENLABS_VOICE_ID)
      : undefined;
  const resolvedVoiceId =
    selection.provider === "cartesia"
      ? resolveCartesiaVoiceId(env)
      : (isCustomVoice && body.voiceId) ||
        operatorElevenLabsVoiceId ||
        DEFAULT_ELEVENLABS_VOICE_ID;
  const resolvedModelId = body.modelId || "eleven_flash_v2_5";
  const paid =
    selection.provider === "elevenlabs" || selection.provider === "cartesia";
  const priceModel = paid ? `elevenlabs/${resolvedModelId}` : undefined;
  const snip = firstSentenceSnip(body.text);
  const wantWav = body.format === "wav";
  let firstLine: SpeechFirstLine | undefined;
  if (snip && snip.endOffset === body.text.trimEnd().length) {
    if (
      selection.provider === "kokoro" &&
      isKokoroFirstLineCacheEnabled(env.KOKORO_FIRST_LINE_CACHE)
    ) {
      firstLine = {
        scope: "global",
        key: buildKokoroCacheKey({
          kokoroVoice: selection.voiceId,
          normalizedText: snip.normalized,
          imageTag: env.KOKORO_SERVICE_IMAGE_TAG,
        }),
      };
    } else if (
      paid &&
      (!wantWav || selection.provider === "cartesia") &&
      !body.withTimestamps &&
      !hasTtsSynthesisOptions(body) &&
      !shouldBypassCloudFirstLineCache({ modelId: resolvedModelId })
    ) {
      const outputFormat = wantWav
        ? `pcm_${WAV_PCM_SAMPLE_RATE}`
        : DEFAULT_OUTPUT_FORMAT;
      firstLine = {
        scope: isCustomVoice ? "org" : "global",
        key: {
          algoVersion: FIRST_SENTENCE_SNIP_VERSION,
          provider: selection.provider,
          voiceId: resolvedVoiceId,
          voiceRevision:
            selection.provider === "cartesia"
              ? `cartesia:${resolvedVoiceId}:${CARTESIA_SONIC_MODEL_ID}:${wantWav ? `pcm${WAV_PCM_SAMPLE_RATE}` : DEFAULT_OUTPUT_FORMAT}`
              : resolveElevenLabsVoiceRevision(
                  resolvedVoiceId,
                  resolvedModelId,
                ),
          sampleRate: wantWav ? WAV_PCM_SAMPLE_RATE : 44100,
          codec: wantWav ? "wav" : "mp3",
          voiceSettingsFingerprint: fingerprintCloudVoiceSettings({
            outputFormat,
          }),
          normalizedText: snip.normalized,
        },
      };
    }
  }
  return {
    isCustomVoice,
    resolvedVoiceId,
    operatorElevenLabsVoiceId,
    resolvedModelId,
    firstLine,
    priceModel,
    snip,
  };
}

/**
 * POST /api/v1/voice/tts
 * Converts text to speech using the voice synthesis service.
 * Supports custom user voices and tracks usage statistics.
 * Includes 20% platform markup on all TTS costs.
 *
 * @param request - Request body with text, voiceId, and optional modelId.
 * @returns Streaming audio response (audio/mpeg).
 */
async function __hono_POST(c: AppContext) {
  let reservation: CreditReservation | undefined;
  let settleUnknown: (() => Promise<unknown>) | undefined;
  let markProviderDispatched: (() => Promise<void>) | undefined;
  let providerWorkMayHaveStarted = false;
  let settlementOrganizationId = "unavailable";
  let settlementProvider = "unknown";
  let settlementUserId = "unavailable";
  const request = c.req.raw;
  const env = c.env;
  const requestStart = Date.now();
  const timings: TtsTimings = {};
  try {
    const decodedRawBody = await timeSpeechPhase(c, "json_decode", () =>
      decodeRequestJson(request),
    );
    let pendingResponse: Response | undefined;
    let body: z.infer<typeof TtsBody> | undefined;
    if (!decodedRawBody.ok) {
      // error-policy:J3 malformed JSON is an explicit invalid request.
      pendingResponse = Response.json(
        { error: "Invalid JSON body" },
        { status: 400 },
      );
    } else {
      const parsed = TtsBody.safeParse(decodedRawBody.value);
      if (parsed.success) body = parsed.data;
      else {
        pendingResponse = Response.json(
          { error: "Invalid request body", details: parsed.error.flatten() },
          { status: 400 },
        );
      }
    }
    const kokoroBaseUrl = env.KOKORO_TTS_URL?.trim();
    const cartesiaApiKey = env.CARTESIA_API_KEY?.trim();
    const cartesiaVoiceId = resolveCartesiaVoiceId(env);
    const providerSelection = body
      ? selectTtsProvider({
          voiceId: body.voiceId,
          cloudflareConfigured: Boolean(env.AI),
          cartesiaConfigured: Boolean(cartesiaApiKey),
          kokoroConfigured: Boolean(kokoroBaseUrl),
        })
      : undefined;
    const maxTextLength =
      providerSelection?.ok && providerSelection.provider === "cloudflare"
        ? CLOUDFLARE_TTS_MAX_CHARACTERS
        : MAX_TEXT_LENGTH;
    if (body && !body.text) {
      pendingResponse = Response.json(
        { error: "No text provided" },
        { status: 400 },
      );
    } else if (body && body.text.length === 0) {
      pendingResponse = Response.json(
        { error: "Text cannot be empty" },
        { status: 400 },
      );
    } else if (body && body.text.length > maxTextLength) {
      pendingResponse = Response.json(
        {
          error: `Text too long. Maximum length is ${maxTextLength} characters`,
        },
        { status: 400 },
      );
    }
    if (
      body &&
      (hasTtsSynthesisOptions(body) || body.withTimestamps === true) &&
      providerSelection?.ok &&
      providerSelection.provider !== "elevenlabs"
    ) {
      pendingResponse = Response.json(
        {
          error:
            "Synthesis options require an explicitly selected ElevenLabs voice",
          code: "unsupported_synthesis_options",
        },
        { status: 400 },
      );
    }
    if (body?.withTimestamps && body.format === "wav") {
      pendingResponse = Response.json(
        { error: "Timed speech requires MP3 output" },
        { status: 400 },
      );
    }
    const synthesis =
      body && !pendingResponse && providerSelection?.ok
        ? prepareSynthesis(body, providerSelection, env)
        : undefined;
    const speechLookup = {
      service: "tts" as const,
      priceModel: synthesis?.priceModel,
      firstLine: synthesis?.firstLine,
      ...(synthesis &&
      body &&
      !hasTtsSynthesisOptions(body) &&
      providerSelection?.provider === "elevenlabs"
        ? {
            elevenVoice: {
              id: synthesis.resolvedVoiceId,
              characters: body.text.length,
            },
          }
        : {}),
    };
    const {
      user,
      apiKeyId,
      admissionSnapshot,
      refreshAuthEntry,
      credential,
      speech,
      ensureInferenceCurrent,
    } = await requireGenerativeRouteCaller(c, {
      compatibility: "raw",
      rateLimitEndpoint: "strict",
      deferStrongCredentialCheck: Boolean(synthesis?.priceModel),
      speech: speechLookup,
    });
    await using credentialGuard = deferredCredentialAdmissionGuard({
      organizationId: () => user.organization_id,
      credential: () => credential,
    });
    settlementOrganizationId = user.organization_id;
    settlementUserId = user.id;
    timings.authMs = Date.now() - requestStart;
    const admissionStart = Date.now();
    if (pendingResponse) {
      timings.admissionMs = Date.now() - admissionStart;
      if (providerSelection && !providerSelection.ok) {
        for (const [name, value] of Object.entries(
          buildTtsObservabilityHeaders(providerSelection.provider, timings),
        )) {
          pendingResponse.headers.set(name, value);
        }
      }
      return pendingResponse;
    }
    if (providerSelection && !providerSelection.ok) {
      logger.warn?.("[Voice TTS API] TTS provider selection failed", {
        provider: providerSelection.provider,
        fallbackReason: providerSelection.fallbackReason,
        code: providerSelection.code,
      });
      timings.admissionMs = Date.now() - admissionStart;
      return Response.json(
        {
          error: providerSelection.error,
          code: providerSelection.code,
        },
        {
          status: providerSelection.status,
          headers: buildTtsObservabilityHeaders(
            providerSelection.provider,
            timings,
          ),
        },
      );
    }
    if (!body || !providerSelection?.ok || !synthesis) {
      throw new Error("Validated TTS request was not retained");
    }
    const { text, voiceId, modelId } = body;
    const {
      firstLine,
      snip,
      resolvedVoiceId,
      resolvedModelId,
      isCustomVoice,
      operatorElevenLabsVoiceId,
    } = synthesis;
    const executionCtx = getGenerativeExecutionContext(c);
    const firstLineKey =
      firstLine && scopedSpeechFirstLine(firstLine, user.organization_id);
    const existing = firstLineKey
      ? speech
        ? speech.firstLine
        : await getCloudFirstLineCacheService().get(firstLineKey)
      : null;
    if (existing) {
      ensureInferenceCurrent?.();
      const bytes =
        "bytesBase64" in existing
          ? Buffer.from(existing.bytesBase64, "base64")
          : existing.bytes;
      const cacheLabel =
        providerSelection.provider === "kokoro"
          ? "hit; kokoro; first-sentence"
          : body.format === "wav"
            ? "hit; first-sentence; wav"
            : "hit; first-sentence";
      timings.admissionMs = Date.now() - admissionStart;
      return new Response(bytes, {
        headers: {
          "Content-Type": existing.contentType,
          "Cache-Control": "no-cache",
          "X-TTS-Cache": cacheLabel,
          ...buildTtsObservabilityHeaders(providerSelection.provider, timings),
        },
      });
    }
    let legacyRead: Promise<SpeechFirstLineAudio | null> | undefined;
    const legacyFirstLine = () => {
      if (!speech || !firstLine || speech.firstLine !== undefined)
        return Promise.resolve(null);
      legacyRead ??= loadSpeechFirstLine(firstLine, user.organization_id);
      return legacyRead;
    };
    const populate = async (bytes: Uint8Array, contentType: string) => {
      if (
        !firstLine ||
        !firstLineKey ||
        !snip ||
        !bytes.length ||
        bytes.length > MAX_FIRST_LINE_CACHE_CAPTURE_BYTES
      )
        return;
      try {
        const previous = await legacyFirstLine();
        let audio = previous;
        if (!previous) {
          const stored = await getCloudFirstLineCacheService().put({
            ...firstLineKey,
            bytes,
            contentType,
            rawText: snip.raw,
            wordCount: snip.wordCount,
            durationMs: 0,
          });
          if (!stored) return;
          audio = {
            bytesBase64: Buffer.from(bytes).toString("base64"),
            contentType,
          };
        }
        if (speech && audio) {
          const { publishSpeechFirstLine } = await import(
            "@elizaos/cloud-shared/lib/services/readonly-inference"
          );
          await publishSpeechFirstLine(firstLine, user.organization_id, audio);
        }
      } catch (error) {
        logger.warn?.("[Voice TTS API] First-line cache population failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
    };
    let delivered = false;
    const deliver = (
      stream: ReadableStream<Uint8Array>,
      contentType: string,
    ) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      const storeCapture = async () => {
        if (delivered && chunks.length)
          await populate(Buffer.concat(chunks), contentType);
      };
      if (executionCtx && firstLine)
        void settleOffResponsePath(executionCtx, storeCapture);
      return stream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk);
            if (firstLine && size <= MAX_FIRST_LINE_CACHE_CAPTURE_BYTES) {
              size += chunk.byteLength;
              if (size <= MAX_FIRST_LINE_CACHE_CAPTURE_BYTES)
                chunks.push(chunk.slice());
              else chunks.length = 0;
            }
          },
          flush() {
            delivered = true;
            if (!executionCtx && firstLine) void storeCapture();
          },
        }),
      );
    };
    // WAV output is opt-in and bypasses the MP3-shaped first-line cache (a
    // different codec); billing/usage are identical to the MP3 path.
    const wantWav = body.format === "wav";
    logger.info(
      `[Voice TTS API] Generating speech for user ${user.id}: ${text.length} chars`,
    );
    logger.info("[Voice TTS API] Selected TTS provider", {
      provider: providerSelection.provider,
      fallbackReason: providerSelection.fallbackReason,
      voiceId: providerSelection.voiceId ?? "default",
    });
    // -------------------------------------------------------------------------
    // Workers AI replaces the hosted free default without changing customer
    // billing. Explicit paid provider voices retain their existing admission.
    // -------------------------------------------------------------------------
    if (providerSelection.provider === "cloudflare") {
      timings.admissionMs = Date.now() - admissionStart;
      const synthesisStart = Date.now();
      ensureInferenceCurrent?.();
      startSponsoredSpeech(c, "cloudflare", "text-to-speech");
      const audio = await synthesizeCloudflareAudio(
        env.AI,
        text,
        wantWav,
        c.req.raw.signal,
        providerSelection.speaker,
      );
      timings.synthesisMs = Date.now() - synthesisStart;
      return new Response(audio, {
        headers: {
          "Content-Type": wantWav ? "audio/wav" : "audio/mpeg",
          "Cache-Control": "no-store",
          ...buildTtsObservabilityHeaders("cloudflare", timings),
          "X-Eliza-TTS-Voice": providerSelection.speaker,
        },
      });
    }
    if (providerSelection.provider === "kokoro") {
      const kokoroVoice = providerSelection.voiceId;
      timings.admissionMs = Date.now() - admissionStart;
      const kokoroStart = Date.now();
      ensureInferenceCurrent?.();
      startSponsoredSpeech(c, "kokoro", "text-to-speech");
      const kokoroResponse = await fetch(
        `${kokoroBaseUrl!.replace(/\/+$/, "")}/api/tts`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, voice: kokoroVoice, speed: 1 }),
          signal: AbortSignal.timeout(30000),
        },
      );
      timings.synthesisMs = Date.now() - kokoroStart;
      if (!kokoroResponse.ok || !kokoroResponse.body) {
        logger.error(
          `[Voice TTS API] Kokoro synthesis failed (${kokoroResponse.status})`,
        );
        return Response.json(
          { error: "TTS synthesis failed" },
          { status: 502 },
        );
      }
      const kokoroContentType =
        kokoroResponse.headers.get("Content-Type") ?? "audio/wav";
      logger.info(
        `[Voice TTS API] Kokoro stream started in ${Date.now() - kokoroStart}ms (voice=${kokoroVoice}, free)`,
      );
      return new Response(
        firstLine
          ? deliver(kokoroResponse.body, kokoroContentType)
          : kokoroResponse.body,
        {
          headers: {
            "Content-Type": kokoroContentType,
            "Cache-Control": "no-store",
            ...buildTtsObservabilityHeaders("kokoro", timings),
            ...(firstLine ? { "X-TTS-Cache": "miss; kokoro" } : {}),
          },
        },
      );
    }
    const ttsCost = speech
      ? speechCostFromEntry(speech.price, { characters: text.length })
      : await calculateTTSCostFromCatalog({
          model: `elevenlabs/${resolvedModelId}`,
          characterCount: text.length,
          cache: getGenerativePricingCacheOptions(c),
        });
    const estimatedCost = isCustomVoice
      ? Math.round(ttsCost.totalCost * CUSTOM_VOICE_TTS_MARKUP * 1000000) /
        1000000
      : ttsCost.totalCost;
    const billingCost = {
      totalCost: estimatedCost,
      baseTotalCost: isCustomVoice
        ? Math.round(
            ttsCost.baseTotalCost * CUSTOM_VOICE_TTS_MARKUP * 1000000,
          ) / 1000000
        : ttsCost.baseTotalCost,
      platformMarkup: isCustomVoice
        ? Math.round(
            ttsCost.platformMarkup * CUSTOM_VOICE_TTS_MARKUP * 1000000,
          ) / 1000000
        : ttsCost.platformMarkup,
    };
    // #16425: the client mints one Idempotency-Key per logical utterance and
    // sends it on BOTH the direct request and the proxy fallback, so a retry
    // after an ambiguous network outcome replays the committed reservation
    // instead of charging the utterance twice. Org-scoped inside reserve().
    // The key is bound to the utterance it names: the same key with another
    // text, voice, model or format is a new paid request, never a replay.
    // Keep the historical billing identity for the ElevenLabs default. Older
    // proxies send this marker explicitly, and a retry may cross a rollout
    // that changed the voice used to synthesize the default.
    const clientIdempotencyKey = request.headers.get("Idempotency-Key");
    const ttsIdempotencyKey = clientIdempotencyKey
      ? `${clientIdempotencyKey}:${settlementDigest({
          text,
          voiceId:
            providerSelection.provider === "elevenlabs" &&
            !isCustomVoice &&
            !operatorElevenLabsVoiceId
              ? LEGACY_DEFAULT_ELEVENLABS_VOICE_ID
              : resolvedVoiceId,
          modelId: resolvedModelId,
          format: body.format ?? "mp3",
          withTimestamps: body.withTimestamps === true,
          synthesis: TtsSynthesisOptions.parse(body),
        })}`
      : null;
    const billingContext: BillingContext = {
      organizationId: user.organization_id,
      userId: user.id,
      apiKeyId,
      model: `elevenlabs/${modelId || "eleven_flash_v2_5"}`,
      provider: "elevenlabs",
      billingSource: "elevenlabs",
      requestId: ttsIdempotencyKey
        ? `voice-tts:${user.organization_id}:${ttsIdempotencyKey}`
        : `voice-tts:${crypto.randomUUID()}`,
      affiliateCode: request.headers.get("X-Affiliate-Code"),
      description: `TTS generation: ${text.length} chars${isCustomVoice ? " (custom voice)" : ""}`,
    };
    const elevenRateMicros = speech?.standardElevenRateMicros;
    let observedSupplierUsd: number | undefined;
    try {
      const admission = await admitFlatGenerativeOperation({
        c,
        context: billingContext,
        apiKeyId,
        cost: billingCost,
        providerExposure: {
          provider: providerSelection.provider,
          ...(elevenRateMicros === undefined
            ? { operation: "text-to-speech" }
            : { maximumUsd: (elevenRateMicros * text.length) / 1e6 }),
          actualProviderUsd: () => observedSupplierUsd,
          uniqueSettlement: ttsIdempotencyKey === null,
        },
        admissionSnapshot,
        refreshAuthEntry,
        credential: credentialGuard.credentialForAdmission(),
        idempotencyKey: ttsIdempotencyKey ?? undefined,
        atomicProviderBoundary: true,
      });
      reservation = admission.reservation;
      settleUnknown = admission.settleUnknown;
      markProviderDispatched = admission.markProviderDispatched;
    } catch (error) {
      if (error instanceof InsufficientCreditsError) {
        if (speech && firstLine && speech.firstLine === undefined) {
          throw new ApiError(
            503,
            "service_unavailable",
            "Checking for a previously cached utterance",
            {
              retryable: true,
              retryAfterSeconds: 1,
            },
          );
        }
        return Response.json(
          {
            // Clients parse `error.code` and `error.resetsAt`.
            error: inferenceFundingRefusal(error, {
              insufficientCreditsMessage:
                "Insufficient credits for text-to-speech",
            }),
            required: error.required,
          },
          { status: 402 },
        );
      }
      throw error;
    }
    timings.admissionMs = Date.now() - admissionStart;
    const startTime = Date.now();
    // WAV fast path: Cartesia Sonic streams raw PCM (~150 ms to first audio,
    // ~0.6 s total, measured live) where the buffered ElevenLabs PCM
    // round-trip takes ~3 s — and WAV requests can't use the MP3 first-line
    // cache. The engine is only substitutable when the caller did NOT pin a
    // voice identity: custom voices and explicit (non-proxy-default)
    // ElevenLabs voice ids keep ElevenLabs. Billing below charges the same
    // ElevenLabs catalog rate either way, so the engine choice never changes
    // the user's price (Cartesia's upstream cost is lower, not higher).
    let wav: Uint8Array<ArrayBuffer> | undefined;
    let audioStream: ReadableStream<Uint8Array> | undefined;
    let synthesisEngine: "elevenlabs" | "cartesia" = "elevenlabs";
    let cartesiaMp3ContentType = "audio/mpeg";
    settlementProvider = providerSelection.provider;
    const markPaidTtsProviderDispatch = async () => {
      ensureInferenceCurrent?.();
      await markProviderDispatched?.();
      providerWorkMayHaveStarted = true;
    };
    if (providerSelection.provider === "cartesia" && cartesiaApiKey) {
      if (wantWav) {
        const cartesia = await synthesizeCartesiaWav({
          apiKey: cartesiaApiKey,
          voiceId: cartesiaVoiceId,
          text,
          sampleRate: WAV_PCM_SAMPLE_RATE,
          maxPcmBytes: MAX_CARTESIA_PCM_BYTES,
          beforeProviderDispatch: markPaidTtsProviderDispatch,
        });
        wav = cartesia.wav;
        synthesisEngine = "cartesia";
        if (firstLine)
          void settleOffResponsePath(executionCtx, () =>
            populate(cartesia.wav, "audio/wav"),
          );
        logger.info("[Voice TTS API] Cartesia WAV synthesis", {
          firstAudioMs: cartesia.firstAudioMs,
          totalMs: cartesia.totalMs,
          pcmBytes: cartesia.pcmBytes,
        });
      } else {
        const cartesia = await synthesizeCartesiaBytes({
          apiKey: cartesiaApiKey,
          voiceId: cartesiaVoiceId,
          text,
          beforeProviderDispatch: markPaidTtsProviderDispatch,
        });
        audioStream = cartesia.body;
        cartesiaMp3ContentType = cartesia.contentType;
        synthesisEngine = "cartesia";
      }
    }
    if (wav === undefined) {
      if (audioStream === undefined) {
        // Only this lane loads the ElevenLabs SDK, so cold requests on the
        // other providers do not evaluate its module graph.
        const { getElevenLabsService } = await import(
          "@elizaos/cloud-shared/lib/services/elevenlabs"
        );
        const elevenlabs = getElevenLabsService(env);
        await markPaidTtsProviderDispatch();
        const synthesis = {
          ...TtsSynthesisOptions.parse(body),
          ...(elevenRateMicros === undefined
            ? {}
            : {
                onBilledCharacters: (n: number) => {
                  observedSupplierUsd = (n * elevenRateMicros) / 1e6;
                },
              }),
          text,
          voiceId: resolvedVoiceId,
          modelId,
        };
        audioStream = body.withTimestamps
          ? await elevenlabs.textToSpeechWithTimestamps(
              synthesis,
              request.signal,
            )
          : await elevenlabs.textToSpeech({
              ...synthesis,
              ...(wantWav
                ? { outputFormat: `pcm_${WAV_PCM_SAMPLE_RATE}` }
                : {}),
            });
      }
      if (wantWav) {
        wav = await drainPcm16ToWav(
          audioStream,
          MAX_WAV_PCM_BYTES,
          WAV_PCM_SAMPLE_RATE,
        );
      }
    }
    const duration = Date.now() - startTime;
    timings.synthesisMs = duration;
    logger.info("[Voice TTS API] Stream started", {
      provider: synthesisEngine,
      fallbackReason: providerSelection.fallbackReason,
      durationMs: duration,
    });
    let billingApplied = false;
    const billingTask = async () => {
      let recoveredFreeHit = false;
      try {
        recoveredFreeHit = Boolean(await legacyFirstLine());
        if (!recoveredFreeHit && speech && wav === undefined && !delivered) {
          await settleUnknown?.();
          return;
        }
        const billing = await billFlatUsage(
          {
            ...billingContext,
            model:
              synthesisEngine === "cartesia"
                ? `cartesia/${CARTESIA_SONIC_MODEL_ID}`
                : billingContext.model,
            provider: synthesisEngine,
          },
          recoveredFreeHit
            ? { totalCost: 0, baseTotalCost: 0, platformMarkup: 0 }
            : billingCost,
          reservation,
        );
        billingApplied = true;
        let userVoiceId: string | null = null;
        let voiceName: string | null = null;
        if (voiceId && isCustomVoice) {
          const voiceUsage = await recordCustomVoiceUsage({
            elevenLabsVoiceId: voiceId,
            organizationId: user.organization_id,
          });
          userVoiceId = voiceUsage.userVoiceId;
          voiceName = voiceUsage.voiceName;
        }
        await usageService.create({
          organization_id: user.organization_id,
          user_id: user.id,
          api_key_id: apiKeyId,
          type: "tts",
          // Attribute the engine that actually synthesized; the CHARGE always
          // comes from the ElevenLabs catalog rate (billingSource below), so a
          // Cartesia-served request costs the user exactly what the
          // ElevenLabs-served one would.
          model:
            synthesisEngine === "cartesia"
              ? CARTESIA_SONIC_MODEL_ID
              : modelId || "eleven_flash_v2_5",
          provider: synthesisEngine,
          input_tokens: Math.ceil(text.length / 4),
          output_tokens: 0,
          input_cost: String(billing.totalCost),
          output_cost: String(0),
          markup: String(billing.platformMarkup),
          duration_ms: duration,
          is_successful: true,
          metadata: {
            voiceId: voiceId || "default",
            userVoiceId: userVoiceId,
            voiceName: voiceName,
            textLength: text.length,
            characterCount: text.length,
            isCustomVoice,
            baseTotalCost: billing.baseTotalCost,
            billingSource: "elevenlabs",
            synthesisEngine,
            ...(recoveredFreeHit
              ? {
                  recoveredFirstLineCacheHit: true,
                  providerBaseCost: billingCost.baseTotalCost,
                }
              : {}),
          },
        });
      } catch (error) {
        if (!billingApplied) {
          if (recoveredFreeHit) await reservation?.reconcile(0);
          else await settleUnknown?.();
        }
        // error-policy:J7 billing and usage persistence run outside the audio
        // response; conservative settlement remains observable on failure.
        logger.error("[Voice TTS API] Failed to create usage record", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
    };
    void settleOffResponsePath(executionCtx, billingTask);
    if (audioStream && wav === undefined && (speech || firstLine))
      audioStream = deliver(audioStream, cartesiaMp3ContentType);
    // WAV path: raw PCM (Cartesia frames or the ElevenLabs PCM stream)
    // buffered and wrapped in a WAV header so codec-less clients can decode
    // it. (Buffered, not streamed — fine for short TTS replies; the MP3 path
    // keeps its chunked streaming below.)
    if (wav !== undefined) {
      return new Response(wav.buffer, {
        headers: {
          "Content-Type": "audio/wav",
          "Cache-Control": "no-cache",
          ...buildTtsObservabilityHeaders(synthesisEngine, timings),
          // Clients can avoid applying the requested pace a second time and
          // remain compatible with deployments predating provider controls.
          ...(body.speed !== undefined
            ? { "X-Eliza-TTS-Speed": String(body.speed) }
            : {}),
          "X-TTS-Cache": "miss",
        },
      });
    }
    return new Response(audioStream, {
      headers: {
        "Content-Type": body.withTimestamps
          ? "application/x-ndjson"
          : cartesiaMp3ContentType,
        "Transfer-Encoding": "chunked",
        ...(body.withTimestamps
          ? { "X-Eliza-TTS-Timing": "character-v1" }
          : {}),
        "Cache-Control": "no-cache",
        ...buildTtsObservabilityHeaders(synthesisEngine, timings),
        // Clients can avoid applying the requested pace a second time and
        // remain compatible with deployments predating provider controls.
        ...(body.speed !== undefined
          ? { "X-Eliza-TTS-Speed": String(body.speed) }
          : {}),
        "X-TTS-Cache": "miss",
      },
    });
  } catch (error) {
    // error-policy:J1 translate provider, billing, and validation failures at
    // the authenticated HTTP boundary without leaking provider response data.
    // Redaction boundary: provider SDK errors can embed the synthesis text or
    // provider response bodies in their message — log only the error type.
    logger.error("[Voice TTS API] Request failed", {
      errorType: error instanceof Error ? error.name : "unknown",
    });
    if (reservation) {
      // A clear rejection before any audio proves nothing was synthesized:
      // the Cartesia REST refusal, or an ElevenLabs SDK error with its status.
      const sdkStatus = elevenLabsSdkErrorStatus(error);
      const rejected =
        (error instanceof CartesiaRestTtsError &&
          error.beforeAudio &&
          isKnownUnacceptedProviderStatus(error.status)) ||
        (sdkStatus !== undefined && isKnownUnacceptedProviderStatus(sdkStatus));
      const failed = reservation;
      await settleOffResponsePath(
        getGenerativeExecutionContext(c),
        async () => {
          if (providerWorkMayHaveStarted && settleUnknown && !rejected)
            await settleUnknown();
          else await failed.reconcile(0);
        },
      );
      logger.warn("[Voice TTS API] Settled failed paid synthesis", {
        organizationId: settlementOrganizationId,
        provider: settlementProvider,
        providerDispatchState: providerWorkMayHaveStarted
          ? "possibly_dispatched"
          : "not_dispatched",
        settlement: providerWorkMayHaveStarted ? "unknown" : "released",
        traceId: c.get("traceId") ?? c.get("requestId") ?? "unavailable",
        userId: settlementUserId,
      });
    }
    const apiError =
      error instanceof ApiError ? error : asGenerativeCacheApiError(error);
    if (apiError) {
      const serialized =
        "toJSON" in apiError && typeof apiError.toJSON === "function"
          ? apiError.toJSON()
          : { error: apiError.message };
      // Retryable refusals (cache warming) carry the header clients retry on.
      return Response.json(serialized, {
        status: apiError.status ?? 500,
        ...("retryAfterSeconds" in serialized &&
        typeof serialized.retryAfterSeconds === "number"
          ? {
              headers: {
                "Retry-After": String(serialized.retryAfterSeconds),
              },
            }
          : {}),
      });
    }
    if (error instanceof CartesiaRestTtsError) {
      const status =
        error.classification === "auth"
          ? error.status === 403
            ? 403
            : 401
          : error.classification === "rate_limit" ||
              error.classification === "quota"
            ? 429
            : error.classification === "bad_request"
              ? 400
              : 502;
      return Response.json(
        {
          error: error.safeProviderMessage,
          provider: "cartesia",
          code: error.classification,
        },
        { status },
      );
    }
    if (error instanceof CloudflareSpeechError) {
      return Response.json(
        { error: error.message, provider: "cloudflare" },
        { status: error.status },
      );
    }
    const errorMessage =
      error instanceof Error
        ? error.message.toLowerCase()
        : typeof error === "string"
          ? error.toLowerCase()
          : "";
    if (
      errorMessage.includes("invalid or expired api key") ||
      errorMessage.includes("invalid or expired token") ||
      errorMessage.includes("api key is inactive") ||
      errorMessage.includes("unauthorized") ||
      errorMessage.includes("authentication required") ||
      errorMessage.includes("forbidden")
    ) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (errorMessage.includes("rate limit")) {
      return Response.json(
        { error: "Rate limit exceeded. Please try again in a moment." },
        { status: 429 },
      );
    }
    if (errorMessage.includes("quota")) {
      return Response.json(
        {
          error:
            "Voice service is temporarily unavailable due to high demand. Please try again in a few moments.",
          type: "service_unavailable",
          retryAfter: "5 minutes",
        },
        { status: 503 },
      );
    }
    if (errorMessage.includes("voice")) {
      return Response.json(
        { error: "Invalid voice ID. Please select a different voice." },
        { status: 400 },
      );
    }
    if (errorMessage.includes("elevenlabs_api_key")) {
      return Response.json(
        { error: "Service not configured" },
        { status: 500 },
      );
    }
    return Response.json(
      { error: "Failed to generate speech. Please try again." },
      { status: 500 },
    );
  }
}
const __hono_app = new Hono<AppEnv>();
__hono_app.post("/", (c) => serveGenerativeInference(c, __hono_POST));
export default __hono_app;
