import { DEFAULT_ELEVENLABS_VOICE_ID } from "@elizaos/host/protocol";
/**
 * ElevenLabs Service
 *
 * Provides text-to-speech and speech-to-text functionality using ElevenLabs API.
 * Follows the configuration patterns from @elizaos/plugin-elevenlabs
 *
 * Note: The @elizaos/plugin-elevenlabs only supports TTS through agent runtime.
 * This service provides both TTS and STT for standalone API usage.
 */

import type { ElevenLabs } from "@elevenlabs/elevenlabs-js";
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { ElizaError } from "@elizaos/core";
import { logger } from "../utils/logger";
import { createTimedSpeechStream } from "./timed-speech-stream";
import { TtsSynthesisOptions } from "./tts-synthesis-options";

/**
 * Configuration for ElevenLabs service.
 */
export interface ElevenLabsConfig {
  apiKey: string;
  voiceId?: string;
  modelId?: string;
  voiceStability?: number;
  voiceSimilarityBoost?: number;
  voiceStyle?: number;
  voiceUseSpeakerBoost?: boolean;
  optimizeStreamingLatency?: number;
  outputFormat?: ElevenLabs.TextToSpeechStreamRequestOutputFormat;
}

type ElevenLabsEnv = Partial<
  Record<
    | "ELEVENLABS_API_KEY"
    | "ELEVENLABS_VOICE_ID"
    | "ELEVENLABS_MODEL_ID"
    | "ELEVENLABS_VOICE_STABILITY"
    | "ELEVENLABS_VOICE_SIMILARITY_BOOST"
    | "ELEVENLABS_VOICE_STYLE"
    | "ELEVENLABS_VOICE_USE_SPEAKER_BOOST"
    | "ELEVENLABS_OPTIMIZE_STREAMING_LATENCY"
    | "ELEVENLABS_OUTPUT_FORMAT",
    string | undefined
  >
>;

function envValue(env: ElevenLabsEnv | undefined, key: keyof ElevenLabsEnv): string | undefined {
  return env?.[key] ?? process.env[key];
}

/**
 * Options for text-to-speech conversion.
 */
export interface TTSOptions extends TtsSynthesisOptions {
  text: string;
  onBilledCharacters?: (characters: number) => void;
  voiceId?: string;
  modelId?: string;
  /** Per-request codec override; falls back to the configured service default. */
  outputFormat?: ElevenLabs.TextToSpeechStreamRequestOutputFormat;
}

async function synthesisWithReceipt<T>(
  response: Promise<T> & {
    withRawResponse(): Promise<{ data: T; rawResponse: { headers: Headers } }>;
  },
  observe: TTSOptions["onBilledCharacters"],
): Promise<T> {
  if (!observe) return response;
  const { data, rawResponse } = await response.withRawResponse();
  const characters = rawResponse.headers.get("character-cost");
  if (characters !== null && /^\d{1,12}$/.test(characters)) observe(Number(characters));
  return data;
}

const TTS_OUTPUT_FORMATS: ReadonlySet<string> = new Set([
  "mp3_22050_32",
  "mp3_24000_48",
  "mp3_44100_32",
  "mp3_44100_64",
  "mp3_44100_96",
  "mp3_44100_128",
  "mp3_44100_192",
  "pcm_8000",
  "pcm_16000",
  "pcm_22050",
  "pcm_24000",
  "pcm_32000",
  "pcm_44100",
  "pcm_48000",
  "ulaw_8000",
  "alaw_8000",
  "opus_48000_32",
  "opus_48000_64",
  "opus_48000_96",
  "opus_48000_128",
  "opus_48000_192",
]);

function isTtsOutputFormat(
  value: string,
): value is ElevenLabs.TextToSpeechStreamRequestOutputFormat {
  return TTS_OUTPUT_FORMATS.has(value);
}

function parseTtsOutputFormat(
  value: string | undefined,
): ElevenLabs.TextToSpeechStreamRequestOutputFormat {
  const resolved = value ?? "mp3_44100_128";
  if (isTtsOutputFormat(resolved)) return resolved;
  throw new ElizaError(`[ElevenLabs TTS] Unsupported output format: ${resolved}`, {
    code: "ELEVENLABS_OUTPUT_FORMAT_INVALID",
    context: { outputFormat: resolved },
    severity: "fatal",
  });
}

/**
 * Options for speech-to-text conversion.
 */
export interface STTOptions {
  audioFile: File | Blob;
  modelId?: Parameters<ElevenLabsClient["speechToText"]["convert"]>[0]["modelId"];
  languageCode?: string;
}

/**
 * Speech-to-text result. `audioDurationSeconds` is the audio the provider
 * transcribed, when the response reports it. Without it, `minAudioDurationSeconds`
 * is the last word end: the audio was at least that long, and trailing audio
 * after the last word is not counted in it.
 */
export interface STTResult {
  transcript: string;
  audioDurationSeconds?: number;
  minAudioDurationSeconds?: number;
}

/**
 * Service for ElevenLabs TTS and STT functionality.
 */
export class ElevenLabsService {
  private client: ElevenLabsClient;
  private config: ElevenLabsConfig;

  constructor(config: ElevenLabsConfig) {
    this.config = config;
    this.client = new ElevenLabsClient({ apiKey: config.apiKey });
  }

  /**
   * Initialize service with environment variables (following plugin patterns)
   */
  static fromEnv(env?: ElevenLabsEnv): ElevenLabsService {
    const apiKey = envValue(env, "ELEVENLABS_API_KEY");

    if (!apiKey) {
      throw new Error("ELEVENLABS_API_KEY environment variable is required");
    }

    const config: ElevenLabsConfig = {
      apiKey,
      voiceId: envValue(env, "ELEVENLABS_VOICE_ID") || DEFAULT_ELEVENLABS_VOICE_ID,
      modelId: envValue(env, "ELEVENLABS_MODEL_ID") || "eleven_flash_v2_5",
      voiceStability: Number.parseFloat(envValue(env, "ELEVENLABS_VOICE_STABILITY") || "0.5"),
      voiceSimilarityBoost: Number.parseFloat(
        envValue(env, "ELEVENLABS_VOICE_SIMILARITY_BOOST") || "0.75",
      ),
      voiceStyle: Number.parseFloat(envValue(env, "ELEVENLABS_VOICE_STYLE") || "0"),
      voiceUseSpeakerBoost: envValue(env, "ELEVENLABS_VOICE_USE_SPEAKER_BOOST") !== "false",
      optimizeStreamingLatency: Number.parseInt(
        envValue(env, "ELEVENLABS_OPTIMIZE_STREAMING_LATENCY") || "4",
      ),
      outputFormat: parseTtsOutputFormat(envValue(env, "ELEVENLABS_OUTPUT_FORMAT")),
    };

    return new ElevenLabsService(config);
  }

  /**
   * Convert text to speech (streaming)
   */
  private speechRequest(options: TTSOptions): ElevenLabs.StreamTextToSpeechRequest {
    const rendering = TtsSynthesisOptions.parse(options);
    return {
      text: options.text,
      modelId: options.modelId || this.config.modelId || "eleven_flash_v2_5",
      outputFormat: options.outputFormat ?? this.config.outputFormat,
      // Legacy level 4 disables normalization. Explicit rendering policy wins.
      optimizeStreamingLatency:
        rendering.applyTextNormalization !== undefined
          ? undefined
          : this.config.optimizeStreamingLatency,
      previousText: rendering.previousText,
      nextText: rendering.nextText,
      applyTextNormalization: rendering.applyTextNormalization,
      voiceSettings: {
        speed: rendering.speed,
        stability: this.config.voiceStability,
        similarityBoost: this.config.voiceSimilarityBoost,
        style: this.config.voiceStyle,
        useSpeakerBoost: this.config.voiceUseSpeakerBoost,
      },
    };
  }

  async textToSpeech(options: TTSOptions): Promise<ReadableStream<Uint8Array>> {
    const voiceId = options.voiceId || this.config.voiceId || DEFAULT_ELEVENLABS_VOICE_ID;
    return synthesisWithReceipt(
      this.client.textToSpeech.stream(voiceId, this.speechRequest(options), { maxRetries: 0 }),
      options.onBilledCharacters,
    );
  }

  /** Streaming audio with provider character timing; no implicit synthesis retry. */
  async textToSpeechWithTimestamps(
    options: Omit<TTSOptions, "outputFormat">,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const voiceId = options.voiceId || this.config.voiceId || DEFAULT_ELEVENLABS_VOICE_ID;
    const controller = new AbortController();
    const generation = this.client.textToSpeech.streamWithTimestamps(
      voiceId,
      {
        ...this.speechRequest(options),
        outputFormat: "mp3_44100_128",
      },
      {
        maxRetries: 0,
        abortSignal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      },
    );
    return createTimedSpeechStream(
      await synthesisWithReceipt(generation, options.onBilledCharacters),
      () => controller.abort(),
    );
  }

  /**
   * Convert speech to text
   */
  async speechToText(options: STTOptions): Promise<STTResult> {
    const modelId: Parameters<ElevenLabsClient["speechToText"]["convert"]>[0]["modelId"] =
      options.modelId === "scribe_v1" ? "scribe_v1" : "scribe_v2";

    const FileConstructor = globalThis.File;
    if (!FileConstructor) {
      throw new Error("File is not available in this environment");
    }
    const audioFile =
      options.audioFile instanceof FileConstructor
        ? options.audioFile
        : new FileConstructor([options.audioFile], "audio");

    logger.info(`[ElevenLabs STT] Transcribing audio: model=${modelId}`);

    const result = await this.client.speechToText.convert(
      {
        file: audioFile,
        modelId,
        languageCode: options.languageCode,
      },
      { maxRetries: 0 },
    );

    // Without `useMultiChannel` or `webhook` the SDK returns one chunk.
    const transcript = result.text || "";
    // Responses without audio_duration_secs still time each word; the last
    // word end is a lower bound on the audio length, not the length itself.
    const lastWordEnd = (result.words ?? []).reduce(
      (last, word) => Math.max(last, word.end ?? 0),
      0,
    );
    if (
      typeof result.audioDurationSecs === "number" &&
      Number.isFinite(result.audioDurationSecs) &&
      result.audioDurationSecs > 0
    ) {
      return { transcript, audioDurationSeconds: result.audioDurationSecs };
    }
    return Number.isFinite(lastWordEnd) && lastWordEnd > 0
      ? { transcript, minAudioDurationSeconds: lastWordEnd }
      : { transcript };
  }

  /**
   * Get available voices
   */
  async getVoices() {
    const response = await this.client.voices.search();
    return response.voices || [];
  }

  /**
   * Create an instant voice clone
   */
  async createInstantVoiceClone(options: {
    name: string;
    description?: string;
    files: File[];
    language?: string;
  }): Promise<{ voiceId: string; name: string }> {
    logger.info(`[ElevenLabs] Creating instant voice clone: ${options.name}`);

    // Use IVC (Instant Voice Cloning) endpoint
    // Language parameter is required by ElevenLabs API (SDK types are outdated)
    const voice = await this.client.voices.ivc.create({
      name: options.name,
      description: options.description,
      language: options.language || "en",
      files: options.files,
    } as Parameters<typeof this.client.voices.ivc.create>[0]);

    return {
      voiceId: voice.voiceId, // Response uses camelCase
      name: options.name, // Name not returned, use the input name
    };
  }

  /**
   * Create a professional voice clone
   * Note: This may be async on ElevenLabs side depending on their API
   */
  async createProfessionalVoiceClone(options: {
    name: string;
    description?: string;
    files: File[];
    language?: string;
  }): Promise<{ voiceId: string; name: string }> {
    logger.info(`[ElevenLabs] Creating professional voice clone: ${options.name}`);

    // Use PVC (Professional Voice Cloning) endpoint
    // Language parameter is required by ElevenLabs API (SDK types are outdated)
    const voice = await this.client.voices.pvc.create({
      name: options.name,
      description: options.description,
      language: options.language || "en",
      files: options.files,
    } as Parameters<typeof this.client.voices.pvc.create>[0]);

    return {
      voiceId: voice.voiceId, // Response uses camelCase
      name: options.name, // Name not returned, use the input name
    };
  }

  /**
   * Delete a voice by ID
   */
  async deleteVoice(voiceId: string): Promise<void> {
    logger.info(`[ElevenLabs] Deleting voice: ${voiceId}`);

    await this.client.voices.delete(voiceId);
  }

  /**
   * Get voice details from ElevenLabs
   */
  async getVoiceById(voiceId: string, options?: Parameters<ElevenLabsClient["voices"]["get"]>[2]) {
    return await this.client.voices.get(voiceId, undefined, options);
  }

  /**
   * Update voice settings
   */
  async updateVoiceSettings(
    voiceId: string,
    settings: {
      name?: string;
      description?: string;
      stability?: number;
      similarityBoost?: number;
    },
  ) {
    logger.info(`[ElevenLabs] Updating voice settings: ${voiceId}`);

    // Use update method to modify voice settings
    return await this.client.voices.update(voiceId, {
      ...settings,
      name: settings.name || undefined,
    } as Parameters<typeof this.client.voices.update>[1]);
  }
}

// Export singleton instance
let serviceInstance: ElevenLabsService | null = null;

export function getElevenLabsService(env?: ElevenLabsEnv): ElevenLabsService {
  if (env) {
    return ElevenLabsService.fromEnv(env);
  }
  if (!serviceInstance) {
    serviceInstance = ElevenLabsService.fromEnv();
  }
  return serviceInstance;
}
