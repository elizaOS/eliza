// SPDX-License-Identifier: MIT
//
// eliza_voice_bridge.cpp — C ABI implementation bridging eliza_voice.h to
// elizaOS/llama.cpp's kokoro_lib, paradee_lib, misaki_g2p (0 GPL), and
// eliza_voice_classifiers (Silero VAD v5).
//
// Compiled exclusively by scripts/build-apple-voice-xcframework.sh into
// Artifacts/ElizaVoice.xcframework. Never links or embeds libggml/libllama
// objects so ElizaVoice.xcframework links alongside ElizaLlama.xcframework
// with zero duplicate symbols.

#include "eliza_voice.h"

#include "gguf.h"
#include "kokoro.h"
#include "misaki-g2p.h"
#include "paradee.h"
#include "silero_vad/silero_vad.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <mutex>
#include <new>
#include <string>
#include <vector>

namespace {

char * dup_cstr(const std::string & s) noexcept {
    char * p = static_cast<char *>(std::malloc(s.size() + 1));
    if (p) {
        std::memcpy(p, s.c_str(), s.size() + 1);
    }
    return p;
}

void set_err(char ** err_out, const std::string & msg) noexcept {
    if (!err_out) return;
    *err_out = dup_cstr(msg);
}

void clear_err(char ** err_out) noexcept {
    if (err_out) *err_out = nullptr;
}

bool probe_gguf_architecture(const std::string & path, std::string & arch_out, std::string & err_out) {
    gguf_init_params params = {
        /* no_alloc = */ true,
        /* ctx      = */ nullptr,
    };
    gguf_context * g = gguf_init_from_file(path.c_str(), params);
    if (!g) {
        err_out = "failed to open GGUF header: " + path;
        return false;
    }
    const int64_t key_id = gguf_find_key(g, "general.architecture");
    if (key_id < 0 || gguf_get_kv_type(g, key_id) != GGUF_TYPE_STRING) {
        gguf_free(g);
        err_out = "GGUF missing string metadata key 'general.architecture': " + path;
        return false;
    }
    const char * val = gguf_get_val_str(g, key_id);
    arch_out = val ? std::string(val) : std::string();
    gguf_free(g);
    return !arch_out.empty();
}

std::vector<std::string> split_after(
    const std::string & text,
    const std::vector<std::string> & boundaries) {
    std::vector<std::string> pieces;
    size_t start = 0;
    size_t i = 0;
    while (i < text.size()) {
        size_t matched = 0;
        for (const std::string & b : boundaries) {
            if (!b.empty() && text.compare(i, b.size(), b) == 0) {
                matched = b.size();
                break;
            }
        }
        if (matched == 0) {
            ++i;
            continue;
        }
        i += matched;
        while (i < text.size() && text[i] == ' ') ++i;
        pieces.push_back(text.substr(start, i - start));
        start = i;
    }
    if (start < text.size()) {
        pieces.push_back(text.substr(start));
    }
    return pieces;
}

bool chunk_paradee_phonemes(
    const eliza_paradee::paradee_model * model,
    const std::string & phonemes,
    size_t max_ids,
    int level,
    std::vector<std::vector<int32_t>> & chunks,
    std::string & err) {
    static const std::vector<std::vector<std::string>> kLevels = {
        { ".", "!", "?", "\xE2\x80\xA6" /* ellipsis */ },
        { ",", ";", ":", "\xE2\x80\x94" /* em-dash */ },
        { " " },
    };
    std::vector<int32_t> ids;
    size_t n_dropped = 0;
    if (eliza_paradee::paradee_phonemes_to_symbol_ids_lenient(model, phonemes, ids, n_dropped, err) !=
        eliza_paradee::PARADEE_OK) {
        return false;
    }
    if (ids.empty()) return true;

    auto append_fit = [&](std::vector<int32_t> piece) {
        if (!chunks.empty() && chunks.back().size() + piece.size() <= max_ids) {
            chunks.back().insert(chunks.back().end(), piece.begin(), piece.end());
        } else {
            chunks.push_back(std::move(piece));
        }
    };

    if (ids.size() <= max_ids) {
        append_fit(std::move(ids));
        return true;
    }
    if (level >= static_cast<int>(kLevels.size())) {
        for (size_t off = 0; off < ids.size(); off += max_ids) {
            const size_t end = std::min(ids.size(), off + max_ids);
            chunks.emplace_back(
                ids.begin() + static_cast<std::ptrdiff_t>(off),
                ids.begin() + static_cast<std::ptrdiff_t>(end));
        }
        return true;
    }
    const std::vector<std::string> pieces = split_after(phonemes, kLevels[static_cast<size_t>(level)]);
    if (pieces.size() <= 1) {
        return chunk_paradee_phonemes(model, phonemes, max_ids, level + 1, chunks, err);
    }
    for (const std::string & piece : pieces) {
        if (!chunk_paradee_phonemes(model, piece, max_ids, level, chunks, err)) {
            return false;
        }
    }
    return true;
}

std::vector<std::string> split_lines_nonempty(const std::string & s) {
    std::vector<std::string> out;
    size_t start = 0;
    while (start < s.size()) {
        const size_t nl = s.find('\n', start);
        const size_t end = (nl == std::string::npos) ? s.size() : nl;
        std::string line = s.substr(start, end - start);
        const size_t first = line.find_first_not_of(" \t\r");
        if (first != std::string::npos) {
            const size_t last = line.find_last_not_of(" \t\r");
            out.push_back(line.substr(first, last - first + 1));
        }
        if (nl == std::string::npos) break;
        start = nl + 1;
    }
    return out;
}

// Kokoro v1.0 voice presets (`voices/<id>.bin`) are always packed as
// `(N, 1, 256)` float32: ref_s[0..127] = decoder style, ref_s[128..255] =
// predictor style. Note that `kokoro.style.dim` in the published GGUF reports
// the per-half dimension (128), NOT the 256-float row stride.
constexpr int kKokoroVoicePresetRowDim = 256;

// Pack consecutive short sentence chunks together up to `max_utf8_bytes` so a
// natural 2-3 sentence assistant reply runs in one smooth forward pass without
// artificial inter-chunk silence gaps, while long text still splits cleanly at
// sentence boundaries well inside the 510-phoneme BERT limit.
std::vector<std::string> pack_phoneme_chunks(
    const std::vector<std::string> & raw_chunks,
    size_t max_codepoints) {
    auto count_cp = [](const std::string & s) -> size_t {
        size_t n = 0;
        for (unsigned char c : s) {
            if ((c & 0xC0u) != 0x80u) ++n;
        }
        return n;
    };
    std::vector<std::string> packed;
    size_t cur_cp = 0;
    for (const std::string & chunk : raw_chunks) {
        if (chunk.empty()) continue;
        const size_t c_cp = count_cp(chunk);
        if (!packed.empty() && (cur_cp + 1 + c_cp) <= max_codepoints) {
            packed.back().push_back(' ');
            packed.back() += chunk;
            cur_cp += 1 + c_cp;
        } else {
            packed.push_back(chunk);
            cur_cp = c_cp;
        }
    }
    return packed;
}

}  // namespace

struct eliza_voice_tts {
    eliza_voice_tts_engine_t engine = ELIZA_VOICE_TTS_AUTO;
    int sample_rate = 24000;

    eliza_kokoro::kokoro_model_ptr kokoro_model;
    eliza_kokoro::kokoro_voice_preset kokoro_voice;

    eliza_paradee::paradee_model_ptr paradee_model;
    int paradee_voice = 0;

    eliza_misaki::misaki_lexicon_ptr misaki_lexicon;

    std::atomic<bool> cancel_requested{false};
    mutable std::mutex mutex;
};

struct eliza_voice_vad {
    silero_vad_handle handle = nullptr;
    std::mutex mutex;
};

namespace {

bool tts_cancel_cb(void * user_data) noexcept {
    auto * tts = static_cast<eliza_voice_tts *>(user_data);
    return tts && tts->cancel_requested.load(std::memory_order_acquire);
}

int transfer_pcm(
    const std::vector<float> & pcm,
    int sample_rate,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out) noexcept {
    *out_pcm = nullptr;
    *out_samples = 0;
    if (out_sample_rate) *out_sample_rate = sample_rate;
    if (pcm.empty()) {
        return ELIZA_VOICE_OK;
    }
    const size_t bytes = pcm.size() * sizeof(float);
    float * buf = static_cast<float *>(std::malloc(bytes));
    if (!buf) {
        set_err(err_out, "eliza_voice_tts: out of memory allocating PCM output");
        return ELIZA_VOICE_E_OOM;
    }
    std::memcpy(buf, pcm.data(), bytes);
    *out_pcm = buf;
    *out_samples = pcm.size();
    return ELIZA_VOICE_OK;
}

int synthesize_phoneme_chunks_locked(
    eliza_voice_tts * tts,
    const std::vector<std::string> & chunks,
    float speed,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out) {
    if (!(speed > 0.0f) || !std::isfinite(speed)) {
        speed = 1.0f;
    }

    std::vector<float> pcm;
    std::string err;

    if (tts->engine == ELIZA_VOICE_TTS_KOKORO) {
        speed = std::min(std::max(speed, 0.5f), 2.0f);
        for (const std::string & chunk : chunks) {
            if (tts->cancel_requested.load(std::memory_order_acquire)) {
                set_err(err_out, "synthesis cancelled");
                return ELIZA_VOICE_E_CANCELLED;
            }
            if (chunk.empty()) continue;
            eliza_kokoro::kokoro_audio audio;
            err.clear();
            const eliza_kokoro::kokoro_status st = eliza_kokoro::kokoro_synthesize_ipa(
                tts->kokoro_model.get(),
                tts->kokoro_voice,
                chunk,
                speed,
                audio,
                err,
                tts_cancel_cb,
                tts);
            if (st == eliza_kokoro::KOKORO_E_CANCELLED ||
                tts->cancel_requested.load(std::memory_order_acquire)) {
                set_err(err_out, "synthesis cancelled");
                return ELIZA_VOICE_E_CANCELLED;
            }
            if (st != eliza_kokoro::KOKORO_OK) {
                set_err(err_out, std::string("kokoro synthesis failed: ") + (err.empty() ? eliza_kokoro::kokoro_status_str(st) : err));
                return st == eliza_kokoro::KOKORO_E_OOM ? ELIZA_VOICE_E_OOM : ELIZA_VOICE_E_SYNTH_FAILED;
            }
            pcm.insert(pcm.end(), audio.samples.begin(), audio.samples.end());
        }
    } else if (tts->engine == ELIZA_VOICE_TTS_PARADEE) {
        float lo = eliza_paradee::PARADEE_MIN_SPEED;
        float hi = eliza_paradee::PARADEE_MAX_SPEED;
        eliza_paradee::paradee_validated_speed(tts->paradee_model.get(), lo, hi);
        speed = std::min(std::max(speed, lo), hi);

        const int validated_ids = eliza_paradee::paradee_validated_max_ids(tts->paradee_model.get());
        const size_t max_ids = static_cast<size_t>(
            std::min(validated_ids > 2 ? validated_ids : eliza_paradee::PARADEE_MAX_INPUT_IDS,
                     eliza_paradee::PARADEE_MAX_INPUT_IDS) - 2);

        eliza_paradee::paradee_synth_options opts;
        opts.speed = speed;
        opts.voice = tts->paradee_voice;
        opts.cancel = tts_cancel_cb;
        opts.cancel_user_data = tts;

        for (const std::string & chunk : chunks) {
            if (tts->cancel_requested.load(std::memory_order_acquire)) {
                set_err(err_out, "synthesis cancelled");
                return ELIZA_VOICE_E_CANCELLED;
            }
            if (chunk.empty()) continue;

            std::vector<std::vector<int32_t>> id_chunks;
            err.clear();
            if (!chunk_paradee_phonemes(tts->paradee_model.get(), chunk, max_ids, 0, id_chunks, err)) {
                set_err(err_out, std::string("paradee phoneme mapping failed: ") + err);
                return ELIZA_VOICE_E_G2P_FAILED;
            }

            std::vector<int32_t> input_ids;
            for (const std::vector<int32_t> & ids : id_chunks) {
                if (tts->cancel_requested.load(std::memory_order_acquire)) {
                    set_err(err_out, "synthesis cancelled");
                    return ELIZA_VOICE_E_CANCELLED;
                }
                input_ids.clear();
                input_ids.reserve(ids.size() + 2);
                input_ids.push_back(eliza_paradee::PARADEE_PAD_ID);
                input_ids.insert(input_ids.end(), ids.begin(), ids.end());
                input_ids.push_back(eliza_paradee::PARADEE_PAD_ID);

                eliza_paradee::paradee_audio audio;
                err.clear();
                const eliza_paradee::paradee_status st = eliza_paradee::paradee_synthesize(
                    tts->paradee_model.get(), input_ids, opts, audio, err);
                if (st == eliza_paradee::PARADEE_CANCELLED ||
                    tts->cancel_requested.load(std::memory_order_acquire)) {
                    set_err(err_out, "synthesis cancelled");
                    return ELIZA_VOICE_E_CANCELLED;
                }
                if (st != eliza_paradee::PARADEE_OK) {
                    set_err(err_out, std::string("paradee synthesis failed: ") + (err.empty() ? eliza_paradee::paradee_status_str(st) : err));
                    return st == eliza_paradee::PARADEE_E_OOM ? ELIZA_VOICE_E_OOM : ELIZA_VOICE_E_SYNTH_FAILED;
                }
                pcm.insert(pcm.end(), audio.samples.begin(), audio.samples.end());
            }
        }
    } else {
        set_err(err_out, "unknown TTS engine kind");
        return ELIZA_VOICE_E_UNSUPPORTED;
    }

    return transfer_pcm(pcm, tts->sample_rate, out_pcm, out_samples, out_sample_rate, err_out);
}

}  // namespace

extern "C" {

void eliza_voice_free_buffer(void * ptr) {
    std::free(ptr);
}

int eliza_voice_espeak_linked(void) {
    const int misaki_espeak = misaki_g2p_espeak_linked();
    const int kokoro_espeak =
        (eliza_kokoro::kokoro_g2p_kind_of_build() == eliza_kokoro::KOKORO_G2P_ESPEAK) ? 1 : 0;
    return (misaki_espeak || kokoro_espeak) ? 1 : 0;
}

eliza_voice_tts_t * eliza_voice_tts_create(
    const eliza_voice_tts_config_t * config,
    char ** err_out) {
    clear_err(err_out);
    if (!config || !config->model_gguf_path || config->model_gguf_path[0] == '\0') {
        set_err(err_out, "eliza_voice_tts_create: model_gguf_path is required");
        return nullptr;
    }

    try {
        eliza_voice_tts_engine_t engine = config->engine;
        std::string err;

        if (engine == ELIZA_VOICE_TTS_AUTO) {
            std::string arch;
            if (!probe_gguf_architecture(config->model_gguf_path, arch, err)) {
                set_err(err_out, err);
                return nullptr;
            }
            if (arch == "kokoro") {
                engine = ELIZA_VOICE_TTS_KOKORO;
            } else if (arch == "paradee") {
                engine = ELIZA_VOICE_TTS_PARADEE;
            } else {
                set_err(err_out, "unsupported TTS GGUF architecture '" + arch + "' (expected 'kokoro' or 'paradee')");
                return nullptr;
            }
        }

        std::unique_ptr<eliza_voice_tts> tts(new (std::nothrow) eliza_voice_tts());
        if (!tts) {
            set_err(err_out, "eliza_voice_tts_create: out of memory");
            return nullptr;
        }
        tts->engine = engine;

        if (config->misaki_lexicon_path && config->misaki_lexicon_path[0] != '\0') {
            tts->misaki_lexicon = eliza_misaki::misaki_load_lexicon(
                config->misaki_lexicon_path,
                nullptr /* Never pass eSpeak data dir — 100% Apache-2.0 */,
                err);
            if (!tts->misaki_lexicon) {
                set_err(err_out, "misaki_load_lexicon failed: " + err);
                return nullptr;
            }
        }

        if (engine == ELIZA_VOICE_TTS_KOKORO) {
            if (!config->voice_path_or_name || config->voice_path_or_name[0] == '\0') {
                set_err(err_out, "eliza_voice_tts_create: Kokoro requires voice_path_or_name (.bin path)");
                return nullptr;
            }
            tts->kokoro_model = eliza_kokoro::kokoro_load_model(config->model_gguf_path, err);
            if (!tts->kokoro_model) {
                set_err(err_out, "kokoro_load_model failed: " + err);
                return nullptr;
            }
            const eliza_kokoro::kokoro_status vst = eliza_kokoro::kokoro_load_voice_preset(
                config->voice_path_or_name, kKokoroVoicePresetRowDim, tts->kokoro_voice, err);
            if (vst != eliza_kokoro::KOKORO_OK) {
                set_err(err_out, "kokoro_load_voice_preset failed: " + err);
                return nullptr;
            }
            tts->sample_rate = eliza_kokoro::kokoro_sample_rate(tts->kokoro_model.get());
        } else if (engine == ELIZA_VOICE_TTS_PARADEE) {
            tts->paradee_model = eliza_paradee::paradee_load_model(config->model_gguf_path, err);
            if (!tts->paradee_model) {
                set_err(err_out, "paradee_load_model failed: " + err);
                return nullptr;
            }
            const int voice = (config->voice_path_or_name && config->voice_path_or_name[0] != '\0')
                ? eliza_paradee::paradee_find_voice(tts->paradee_model.get(), config->voice_path_or_name)
                : eliza_paradee::paradee_default_voice(tts->paradee_model.get());
            if (voice < 0) {
                set_err(err_out, std::string("paradee voice not found: ") +
                        (config->voice_path_or_name ? config->voice_path_or_name : "(default)"));
                return nullptr;
            }
            tts->paradee_voice = voice;
            tts->sample_rate = eliza_paradee::paradee_sample_rate(tts->paradee_model.get());
        } else {
            set_err(err_out, "eliza_voice_tts_create: unsupported engine kind");
            return nullptr;
        }

        return tts.release();
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_tts_create exception: ") + ex.what());
        return nullptr;
    } catch (...) {
        set_err(err_out, "eliza_voice_tts_create: unknown C++ exception");
        return nullptr;
    }
}

eliza_voice_tts_engine_t eliza_voice_tts_engine_kind(const eliza_voice_tts_t * tts) {
    return tts ? tts->engine : ELIZA_VOICE_TTS_AUTO;
}

int eliza_voice_tts_sample_rate(const eliza_voice_tts_t * tts) {
    return tts ? tts->sample_rate : 0;
}

int eliza_voice_tts_set_voice(
    eliza_voice_tts_t * tts,
    const char * voice_path_or_name,
    char ** err_out) {
    clear_err(err_out);
    if (!tts || !voice_path_or_name || voice_path_or_name[0] == '\0') {
        set_err(err_out, "eliza_voice_tts_set_voice: invalid argument");
        return ELIZA_VOICE_E_INVALID_ARG;
    }

    try {
        std::lock_guard<std::mutex> lock(tts->mutex);
        std::string err;
        if (tts->engine == ELIZA_VOICE_TTS_KOKORO) {
            eliza_kokoro::kokoro_voice_preset next_voice;
            const eliza_kokoro::kokoro_status st = eliza_kokoro::kokoro_load_voice_preset(
                voice_path_or_name, kKokoroVoicePresetRowDim, next_voice, err);
            if (st != eliza_kokoro::KOKORO_OK) {
                set_err(err_out, "kokoro_load_voice_preset failed: " + err);
                return ELIZA_VOICE_E_LOAD_FAILED;
            }
            tts->kokoro_voice = std::move(next_voice);
            return ELIZA_VOICE_OK;
        }
        if (tts->engine == ELIZA_VOICE_TTS_PARADEE) {
            const int voice = eliza_paradee::paradee_find_voice(tts->paradee_model.get(), voice_path_or_name);
            if (voice < 0) {
                set_err(err_out, std::string("paradee voice not found: ") + voice_path_or_name);
                return ELIZA_VOICE_E_INVALID_ARG;
            }
            tts->paradee_voice = voice;
            return ELIZA_VOICE_OK;
        }
        set_err(err_out, "unsupported TTS engine");
        return ELIZA_VOICE_E_UNSUPPORTED;
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_tts_set_voice exception: ") + ex.what());
        return ELIZA_VOICE_E_LOAD_FAILED;
    } catch (...) {
        set_err(err_out, "eliza_voice_tts_set_voice: unknown C++ exception");
        return ELIZA_VOICE_E_LOAD_FAILED;
    }
}

int eliza_voice_tts_phonemize(
    const eliza_voice_tts_t * tts,
    const char * text,
    char ** phonemes_out,
    char ** err_out) {
    clear_err(err_out);
    if (phonemes_out) *phonemes_out = nullptr;
    if (!tts || !text || !phonemes_out) {
        set_err(err_out, "eliza_voice_tts_phonemize: invalid argument");
        return ELIZA_VOICE_E_INVALID_ARG;
    }

    try {
        std::lock_guard<std::mutex> lock(tts->mutex);
        if (!tts->misaki_lexicon) {
            set_err(err_out, "eliza_voice_tts_phonemize: no misaki lexicon loaded");
            return ELIZA_VOICE_E_G2P_FAILED;
        }
        std::vector<std::string> chunks;
        std::string err;
        if (!eliza_misaki::misaki_phonemize_chunks(tts->misaki_lexicon.get(), text, chunks, err)) {
            set_err(err_out, "misaki_phonemize_chunks failed: " + err);
            return ELIZA_VOICE_E_G2P_FAILED;
        }
        std::string joined;
        for (size_t i = 0; i < chunks.size(); ++i) {
            if (i > 0) joined.push_back('\n');
            joined += chunks[i];
        }
        *phonemes_out = dup_cstr(joined);
        if (!*phonemes_out) {
            set_err(err_out, "eliza_voice_tts_phonemize: out of memory");
            return ELIZA_VOICE_E_OOM;
        }
        return ELIZA_VOICE_OK;
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_tts_phonemize exception: ") + ex.what());
        return ELIZA_VOICE_E_G2P_FAILED;
    } catch (...) {
        set_err(err_out, "eliza_voice_tts_phonemize: unknown C++ exception");
        return ELIZA_VOICE_E_G2P_FAILED;
    }
}

void eliza_voice_tts_cancel(eliza_voice_tts_t * tts) {
    if (tts) {
        tts->cancel_requested.store(true, std::memory_order_release);
    }
}

int eliza_voice_tts_synthesize(
    eliza_voice_tts_t * tts,
    const char * text,
    float speed,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out) {
    clear_err(err_out);
    if (out_pcm) *out_pcm = nullptr;
    if (out_samples) *out_samples = 0;
    if (!tts || !text || !out_pcm || !out_samples) {
        set_err(err_out, "eliza_voice_tts_synthesize: invalid argument");
        return ELIZA_VOICE_E_INVALID_ARG;
    }

    try {
        std::lock_guard<std::mutex> lock(tts->mutex);
        tts->cancel_requested.store(false, std::memory_order_release);
        if (out_sample_rate) *out_sample_rate = tts->sample_rate;

        if (!tts->misaki_lexicon) {
            set_err(err_out, "eliza_voice_tts_synthesize: misaki lexicon is required for natural text synthesis");
            return ELIZA_VOICE_E_G2P_FAILED;
        }

        std::vector<std::string> chunks;
        std::string err;
        if (!eliza_misaki::misaki_phonemize_chunks(tts->misaki_lexicon.get(), text, chunks, err)) {
            set_err(err_out, "misaki G2P failed: " + err);
            return ELIZA_VOICE_E_G2P_FAILED;
        }
        if (chunks.empty()) {
            return ELIZA_VOICE_OK;
        }
        const size_t max_pack = (tts->engine == ELIZA_VOICE_TTS_PARADEE) ? 320 : 420;
        const std::vector<std::string> packed_chunks = pack_phoneme_chunks(chunks, max_pack);

        return synthesize_phoneme_chunks_locked(
            tts, packed_chunks, speed, out_pcm, out_samples, out_sample_rate, err_out);
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_tts_synthesize exception: ") + ex.what());
        return ELIZA_VOICE_E_SYNTH_FAILED;
    } catch (...) {
        set_err(err_out, "eliza_voice_tts_synthesize: unknown C++ exception");
        return ELIZA_VOICE_E_SYNTH_FAILED;
    }
}

int eliza_voice_tts_synthesize_phonemes(
    eliza_voice_tts_t * tts,
    const char * phonemes_utf8,
    float speed,
    float ** out_pcm,
    size_t * out_samples,
    int * out_sample_rate,
    char ** err_out) {
    clear_err(err_out);
    if (out_pcm) *out_pcm = nullptr;
    if (out_samples) *out_samples = 0;
    if (!tts || !phonemes_utf8 || !out_pcm || !out_samples) {
        set_err(err_out, "eliza_voice_tts_synthesize_phonemes: invalid argument");
        return ELIZA_VOICE_E_INVALID_ARG;
    }

    try {
        std::lock_guard<std::mutex> lock(tts->mutex);
        tts->cancel_requested.store(false, std::memory_order_release);
        if (out_sample_rate) *out_sample_rate = tts->sample_rate;

        const std::vector<std::string> chunks = split_lines_nonempty(phonemes_utf8);
        if (chunks.empty()) {
            return ELIZA_VOICE_OK;
        }
        return synthesize_phoneme_chunks_locked(
            tts, chunks, speed, out_pcm, out_samples, out_sample_rate, err_out);
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_tts_synthesize_phonemes exception: ") + ex.what());
        return ELIZA_VOICE_E_SYNTH_FAILED;
    } catch (...) {
        set_err(err_out, "eliza_voice_tts_synthesize_phonemes: unknown C++ exception");
        return ELIZA_VOICE_E_SYNTH_FAILED;
    }
}

void eliza_voice_tts_free(eliza_voice_tts_t * tts) {
    delete tts;
}

/* ── Silero VAD v5 ────────────────────────────────────────────────────── */

eliza_voice_vad_t * eliza_voice_vad_create(
    const char * model_gguf_path,
    char ** err_out) {
    clear_err(err_out);
    if (!model_gguf_path || model_gguf_path[0] == '\0') {
        set_err(err_out, "eliza_voice_vad_create: model_gguf_path is required");
        return nullptr;
    }

    try {
        silero_vad_handle handle = nullptr;
        const int rc = silero_vad_open(model_gguf_path, &handle);
        if (rc != 0 || !handle) {
            set_err(err_out, "silero_vad_open failed with rc=" + std::to_string(rc) +
                    " for '" + std::string(model_gguf_path) + "'");
            return nullptr;
        }
        auto * vad = new (std::nothrow) eliza_voice_vad();
        if (!vad) {
            silero_vad_close(handle);
            set_err(err_out, "eliza_voice_vad_create: out of memory");
            return nullptr;
        }
        vad->handle = handle;
        return vad;
    } catch (const std::exception & ex) {
        set_err(err_out, std::string("eliza_voice_vad_create exception: ") + ex.what());
        return nullptr;
    } catch (...) {
        set_err(err_out, "eliza_voice_vad_create: unknown C++ exception");
        return nullptr;
    }
}

int eliza_voice_vad_reset(eliza_voice_vad_t * vad) {
    if (!vad || !vad->handle) return ELIZA_VOICE_E_INVALID_ARG;
    std::lock_guard<std::mutex> lock(vad->mutex);
    return silero_vad_reset_state(vad->handle) == 0 ? ELIZA_VOICE_OK : ELIZA_VOICE_E_VAD_FAILED;
}

int eliza_voice_vad_process(
    eliza_voice_vad_t * vad,
    const float * pcm_16khz,
    size_t n_samples,
    float * speech_prob_out,
    char ** err_out) {
    clear_err(err_out);
    if (speech_prob_out) *speech_prob_out = 0.0f;
    if (!vad || !vad->handle || !pcm_16khz || !speech_prob_out) {
        set_err(err_out, "eliza_voice_vad_process: invalid argument");
        return ELIZA_VOICE_E_INVALID_ARG;
    }
    if (n_samples != ELIZA_VOICE_VAD_WINDOW_SAMPLES) {
        set_err(err_out, "eliza_voice_vad_process: expected exactly 512 samples @ 16 kHz");
        return ELIZA_VOICE_E_INVALID_ARG;
    }

    std::lock_guard<std::mutex> lock(vad->mutex);
    const int rc = silero_vad_process(vad->handle, pcm_16khz, n_samples, speech_prob_out);
    if (rc != 0) {
        set_err(err_out, "silero_vad_process failed with rc=" + std::to_string(rc));
        return ELIZA_VOICE_E_VAD_FAILED;
    }
    return ELIZA_VOICE_OK;
}

int eliza_voice_vad_resample_linear(
    const float * src,
    size_t n_in,
    int src_rate_hz,
    float * dst,
    size_t dst_capacity,
    int dst_rate_hz) {
    return silero_vad_resample_linear(src, n_in, src_rate_hz, dst, dst_capacity, dst_rate_hz);
}

const char * eliza_voice_vad_backend(void) {
    return silero_vad_active_backend();
}

void eliza_voice_vad_free(eliza_voice_vad_t * vad) {
    if (!vad) return;
    if (vad->handle) {
        silero_vad_close(vad->handle);
        vad->handle = nullptr;
    }
    delete vad;
}

}  // extern "C"
