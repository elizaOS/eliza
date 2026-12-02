/* SPDX-License-Identifier: MIT
 *
 * eliza_voice.h — Minimal C ABI for local on-device neural TTS
 * (Kokoro-82M + Paradee-8M + Apache-2.0 Misaki G2P) and Silero VAD v5.
 *
 * Compiled into ElizaVoice.xcframework from the pinned elizaOS/llama.cpp
 * revision without duplicating libggml/libllama symbols from ElizaLlama.
 * Built with -DMISAKI_G2P_ESPEAK=OFF and -DKOKORO_ENABLE_ESPEAK=OFF (0 GPL).
 */

#ifndef ELIZA_VOICE_H
#define ELIZA_VOICE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ELIZA_VOICE_ABI_VERSION 1

/* Native Silero VAD v5 frame geometry (16 kHz mono, 512 samples = 32 ms). */
#define ELIZA_VOICE_VAD_SAMPLE_RATE_HZ 16000
#define ELIZA_VOICE_VAD_WINDOW_SAMPLES 512

/* Status codes returned by eliza_voice_* entry points. */
typedef enum eliza_voice_status {
    ELIZA_VOICE_OK              = 0,
    ELIZA_VOICE_E_INVALID_ARG   = -1,
    ELIZA_VOICE_E_LOAD_FAILED   = -2,
    ELIZA_VOICE_E_G2P_FAILED    = -3,
    ELIZA_VOICE_E_SYNTH_FAILED  = -4,
    ELIZA_VOICE_E_CANCELLED     = -5,
    ELIZA_VOICE_E_OOM           = -6,
    ELIZA_VOICE_E_VAD_FAILED    = -7,
    ELIZA_VOICE_E_UNSUPPORTED   = -8,
} eliza_voice_status_t;

/* TTS backend selected explicitly or detected from GGUF general.architecture. */
typedef enum eliza_voice_tts_engine {
    ELIZA_VOICE_TTS_AUTO    = 0,
    ELIZA_VOICE_TTS_KOKORO  = 1,
    ELIZA_VOICE_TTS_PARADEE = 2,
} eliza_voice_tts_engine_t;

/* Configuration passed to eliza_voice_tts_create(). */
typedef struct eliza_voice_tts_config {
    eliza_voice_tts_engine_t engine;
    const char * model_gguf_path;      /* Required: kokoro or paradee .gguf path */
    const char * voice_path_or_name;   /* Kokoro: .bin voice vector path; Paradee: optional voice name (NULL = default) */
    const char * misaki_lexicon_path;  /* Path to misaki-en-us.lex (required for natural Apache-2.0 G2P) */
} eliza_voice_tts_config_t;

typedef struct eliza_voice_tts eliza_voice_tts_t;
typedef struct eliza_voice_vad eliza_voice_vad_t;

/* ABI version compiled into CElizaVoice headers. */
int eliza_voice_abi_version(void);

/* Release any buffer or error string allocated by eliza_voice_* functions. */
void eliza_voice_free_buffer(void * ptr);

/* Returns 1 if any GPL eSpeak-NG library was linked (expected: always 0). */
int eliza_voice_espeak_linked(void);

/* ── Neural TTS (Kokoro-82M / Paradee-8M + Misaki G2P) ────────────────── */

/* Create a loaded TTS engine handle. Returns NULL on error and populates
 * *err_out (if non-NULL) with a malloc'd UTF-8 message to release via
 * eliza_voice_free_buffer(). */
eliza_voice_tts_t * eliza_voice_tts_create(
    const eliza_voice_tts_config_t * config,
    char ** err_out);

/* Returns the active TTS engine kind (KOKORO or PARADEE), or AUTO on NULL. */
eliza_voice_tts_engine_t eliza_voice_tts_engine_kind(const eliza_voice_tts_t * tts);

/* Returns the model output sample rate in Hz (24000), or 0 on NULL. */
int eliza_voice_tts_sample_rate(const eliza_voice_tts_t * tts);

/* Hot-swap voice preset (Kokoro .bin path or Paradee voice id) without
 * reloading model weights. */
int eliza_voice_tts_set_voice(
    eliza_voice_tts_t * tts,
    const char * voice_path_or_name,
    char ** err_out);

/* Convert English UTF-8 text into Misaki phoneme chunks separated by '\n'.
 * Caller releases *phonemes_out with eliza_voice_free_buffer(). */
int eliza_voice_tts_phonemize(
    const eliza_voice_tts_t * tts,
    const char * text,
    char ** phonemes_out,
    char ** err_out);

/* Request cancellation of an in-flight synthesis call (thread-safe). */
void eliza_voice_tts_cancel(eliza_voice_tts_t * tts);

/* Synthesize UTF-8 English text to mono Float32 PCM at the model's native
 * sample rate (24 kHz). On success returns ELIZA_VOICE_OK and sets *out_pcm
 * (release with eliza_voice_free_buffer()), *out_samples, and *out_sample_rate. */
int eliza_voice_tts_synthesize(
    eliza_voice_tts_t * tts,
    const char * text,
    float speed,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out);

/* Synthesize precomputed Misaki/Kokoro IPA phonemes directly (bypasses G2P). */
int eliza_voice_tts_synthesize_phonemes(
    eliza_voice_tts_t * tts,
    const char * phonemes_utf8,
    float speed,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out);

/* Destroy a TTS handle. NULL-safe. */
void eliza_voice_tts_free(eliza_voice_tts_t * tts);

/* ── Silero VAD v5 (Pure C11 MIT) ─────────────────────────────────────── */

/* Create a Silero VAD v5 session from silero-vad-v5.gguf. */
eliza_voice_vad_t * eliza_voice_vad_create(
    const char * model_gguf_path,
    char ** err_out);

/* Reset LSTM hidden/cell state at utterance boundaries. */
int eliza_voice_vad_reset(eliza_voice_vad_t * vad);

/* Score a single 512-sample 16 kHz mono Float32 PCM frame.
 * Writes speech probability in [0, 1] into *speech_prob_out. */
int eliza_voice_vad_process(
    eliza_voice_vad_t * vad,
    const float * pcm_16khz,
    size_t n_samples,
    float * speech_prob_out,
    char ** err_out);

/* Resample mono Float32 PCM from src_rate_hz to dst_rate_hz using Silero VAD's
 * linear resampler. Returns sample count written or negative errno. */
int eliza_voice_vad_resample_linear(
    const float * src,
    size_t n_in,
    int src_rate_hz,
    float * dst,
    size_t dst_capacity,
    int dst_rate_hz);

/* Diagnostic backend label (e.g. "native-cpu"). Never NULL. */
const char * eliza_voice_vad_backend(void);

/* Destroy a Silero VAD handle. NULL-safe. */
void eliza_voice_vad_free(eliza_voice_vad_t * vad);

#ifdef __cplusplus
}
#endif

#endif /* ELIZA_VOICE_H */
