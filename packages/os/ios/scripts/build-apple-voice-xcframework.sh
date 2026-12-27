#!/usr/bin/env bash
# Reproducible Apple XCFramework builder for ElizaLocalVoice
# (Kokoro-82M + Paradee-8M + Apache-2.0 Misaki G2P + Silero VAD v5).
#
# Reads the exact pinned elizaOS/llama.cpp repository and commit from:
#   packages/os/android/local-inference/engine.lock.json
# so ElizaVoice.xcframework and ElizaLlama.xcframework share the exact same
# upstream revision and GGML_MAX_NAME=128 ABI with ZERO duplicate ggml symbols
# and ZERO GPL / eSpeak-NG code (-DMISAKI_G2P_ESPEAK=OFF -DKOKORO_ENABLE_ESPEAK=OFF).
#
# Usage:
#   ./scripts/build-apple-voice-xcframework.sh
#
# Optional environment overrides:
#   ELIZA_LLAMA_SRC             Path to an existing elizaOS/llama.cpp checkout
#   ELIZA_LLAMA_ALLOW_UNPINNED  Set to 1 to skip exact commit verification on ELIZA_LLAMA_SRC
#   ELIZA_VOICE_BUILD_ROOT      Scratch build directory (default: /tmp/eliza-voice-apple-build)
#   ELIZA_VOICE_JOBS            Parallel build jobs (default: hw.logicalcpu)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_PKG_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_FILE="$(cd "${IOS_PKG_DIR}/../android/local-inference" && pwd)/engine.lock.json"
OUT_XCFRAMEWORK="${IOS_PKG_DIR}/Artifacts/ElizaVoice.xcframework"
BRIDGE_SRC="${IOS_PKG_DIR}/Sources/CElizaVoice/bridge/eliza_voice_bridge.cpp"
BRIDGE_INC="${IOS_PKG_DIR}/Sources/CElizaVoice/include"
BUILD_ROOT="${ELIZA_VOICE_BUILD_ROOT:-/tmp/eliza-voice-apple-build}"
JOBS="${ELIZA_VOICE_JOBS:-$(sysctl -n hw.logicalcpu)}"

IOS_MIN_OS="17.0"
MACOS_MIN_OS="14.0"

if [[ ! -f "${LOCK_FILE}" ]]; then
    echo "[eliza-voice-apple] ERROR: engine.lock.json not found at ${LOCK_FILE}" >&2
    exit 1
fi

if [[ ! -f "${BRIDGE_SRC}" ]]; then
    echo "[eliza-voice-apple] ERROR: C ABI bridge source not found at ${BRIDGE_SRC}" >&2
    exit 1
fi

for tool in cmake ninja xcrun xcodebuild node git nm; do
    if ! command -v "${tool}" >/dev/null 2>&1; then
        echo "[eliza-voice-apple] ERROR: required tool '${tool}' not found in PATH" >&2
        exit 1
    fi
done

ENGINE_REPO="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).engine.repository' "${LOCK_FILE}")"
ENGINE_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).engine.commit' "${LOCK_FILE}")"

echo "[eliza-voice-apple] Pinned engine: ${ENGINE_REPO} @ ${ENGINE_COMMIT}"
echo "[eliza-voice-apple] Build root:    ${BUILD_ROOT}"
echo "[eliza-voice-apple] Output:        ${OUT_XCFRAMEWORK}"

mkdir -p "${BUILD_ROOT}"

if [[ -n "${ELIZA_LLAMA_SRC:-}" ]]; then
    LLAMA_SRC="$(cd "${ELIZA_LLAMA_SRC}" && pwd)"
    if [[ ! -f "${LLAMA_SRC}/CMakeLists.txt" ]]; then
        echo "[eliza-voice-apple] ERROR: ELIZA_LLAMA_SRC=${LLAMA_SRC} does not contain CMakeLists.txt" >&2
        exit 1
    fi
    if [[ "${ELIZA_LLAMA_ALLOW_UNPINNED:-0}" != "1" ]]; then
        HEAD_SHA="$(git -C "${LLAMA_SRC}" rev-parse HEAD)"
        if [[ "${HEAD_SHA}" != "${ENGINE_COMMIT}" ]]; then
            echo "[eliza-voice-apple] ERROR: ELIZA_LLAMA_SRC is at ${HEAD_SHA}, expected ${ENGINE_COMMIT}" >&2
            exit 1
        fi
    fi
elif [[ -d "/tmp/eliza-llama-apple-build/llama.cpp/.git" ]] && \
     [[ "$(git -C /tmp/eliza-llama-apple-build/llama.cpp rev-parse HEAD 2>/dev/null || true)" == "${ENGINE_COMMIT}" ]]; then
    LLAMA_SRC="/tmp/eliza-llama-apple-build/llama.cpp"
    echo "[eliza-voice-apple] Reusing verified pinned checkout at ${LLAMA_SRC}"
else
    LLAMA_SRC="${BUILD_ROOT}/llama.cpp"
    if [[ -d "${LLAMA_SRC}/.git" ]]; then
        HEAD_SHA="$(git -C "${LLAMA_SRC}" rev-parse HEAD 2>/dev/null || true)"
        if [[ "${HEAD_SHA}" != "${ENGINE_COMMIT}" ]]; then
            echo "[eliza-voice-apple] Updating ${LLAMA_SRC} to ${ENGINE_COMMIT}..."
            git -C "${LLAMA_SRC}" remote set-url origin "${ENGINE_REPO}"
            git -C "${LLAMA_SRC}" fetch --depth 1 origin "${ENGINE_COMMIT}"
            git -C "${LLAMA_SRC}" checkout -q --force FETCH_HEAD
        else
            echo "[eliza-voice-apple] Reusing pinned checkout at ${LLAMA_SRC}"
        fi
    else
        echo "[eliza-voice-apple] Cloning ${ENGINE_REPO} @ ${ENGINE_COMMIT}..."
        rm -rf "${LLAMA_SRC}"
        mkdir -p "${LLAMA_SRC}"
        git -C "${LLAMA_SRC}" init -q
        git -C "${LLAMA_SRC}" remote add origin "${ENGINE_REPO}"
        git -C "${LLAMA_SRC}" fetch --depth 1 origin "${ENGINE_COMMIT}"
        git -C "${LLAMA_SRC}" checkout -q FETCH_HEAD
    fi
fi

COMMON_FLAGS="-Wno-macro-redefined -Wno-shorten-64-to-32 -Wno-unused-command-line-argument"

COMMON_CMAKE_ARGS=(
    -G Ninja
    -DCMAKE_BUILD_TYPE=Release
    -DBUILD_SHARED_LIBS=OFF
    -DLLAMA_BUILD_APP=OFF
    -DLLAMA_BUILD_COMMON=OFF
    -DLLAMA_BUILD_EXAMPLES=OFF
    -DLLAMA_BUILD_TOOLS=OFF
    -DLLAMA_BUILD_TESTS=OFF
    -DLLAMA_BUILD_SERVER=OFF
    -DLLAMA_BUILD_MTMD=OFF
    -DLLAMA_OPENSSL=OFF
    -DLLAMA_BUILD_OMNIVOICE=ON
    -DLLAMA_BUILD_KOKORO=ON
    -DLLAMA_BUILD_PARADEE=ON
    -DLLAMA_BUILD_MISAKI_G2P=ON
    -DLLAMA_BUILD_PARAKEET=OFF
    -DKOKORO_ENABLE_ESPEAK=OFF
    -DMISAKI_G2P_ESPEAK=OFF
    -DMISAKI_G2P_BUILD_TESTS=OFF
    -DGGML_METAL=OFF
    -DGGML_BLAS_DEFAULT=ON
    -DGGML_NATIVE=OFF
    -DGGML_OPENMP=OFF
    -DGGML_CCACHE=OFF
)

verify_slice_hygiene() {
    local lib_path="$1"
    local slice="$2"

    # 1. Confirm ZERO GPL libespeak-ng external C symbols (_espeak_* / _espeak_ng_*).
    if nm -u "${lib_path}" 2>/dev/null | grep -E "^_espeak(_ng)?_" >/dev/null; then
        echo "[eliza-voice-apple] ERROR: GPL libespeak-ng symbols detected in ${slice} (${lib_path})!" >&2
        nm -u "${lib_path}" | grep -E "^_espeak(_ng)?_" >&2
        exit 1
    fi

    # 2. Confirm ZERO ggml/gguf/llama defined symbols (prevents duplicate symbol link errors with ElizaLlama).
    if nm -gU "${lib_path}" 2>/dev/null | grep -E " _(ggml_|gguf_|llama_)" >/dev/null; then
        echo "[eliza-voice-apple] ERROR: ggml/gguf/llama symbols leaked into ${slice} (${lib_path})!" >&2
        nm -gU "${lib_path}" | grep -E " _(ggml_|gguf_|llama_)" | head -n 20 >&2
        exit 1
    fi

    # 3. Confirm required C ABI entry points are defined and exported.
    for sym in \
        _eliza_voice_tts_create \
        _eliza_voice_tts_synthesize \
        _eliza_voice_tts_free \
        _eliza_voice_vad_create \
        _eliza_voice_vad_process \
        _eliza_voice_vad_free \
        _eliza_voice_espeak_linked; do
        if ! nm -gU "${lib_path}" 2>/dev/null | grep -q " ${sym}$"; then
            echo "[eliza-voice-apple] ERROR: missing exported symbol ${sym} in ${slice} (${lib_path})" >&2
            exit 1
        fi
    done

    echo "[eliza-voice-apple] Hygiene verified for ${slice}: 0 GPL espeak refs, 0 duplicate ggml/llama defs, all eliza_voice_* exported."
}

build_slice() {
    local slice="$1"
    local build_dir="${BUILD_ROOT}/build-${slice}"
    local stage_dir="${BUILD_ROOT}/stage-${slice}"
    local extra_args=()
    local sdk_name=""
    local sdk_path=""
    local min_os_flag=""

    case "${slice}" in
        iphoneos)
            sdk_name="iphoneos"
            sdk_path="$(xcrun --sdk iphoneos --show-sdk-path)"
            min_os_flag="-mios-version-min=${IOS_MIN_OS}"
            extra_args=(
                -DCMAKE_SYSTEM_NAME=iOS
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${IOS_MIN_OS}"
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} ${min_os_flag}"
            )
            ;;
        iphonesimulator)
            sdk_name="iphonesimulator"
            sdk_path="$(xcrun --sdk iphonesimulator --show-sdk-path)"
            min_os_flag="-mios-simulator-version-min=${IOS_MIN_OS}"
            extra_args=(
                -DCMAKE_SYSTEM_NAME=iOS
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${IOS_MIN_OS}"
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} ${min_os_flag}"
            )
            ;;
        macos)
            sdk_name="macosx"
            sdk_path="$(xcrun --sdk macosx --show-sdk-path)"
            min_os_flag="-mmacosx-version-min=${MACOS_MIN_OS}"
            extra_args=(
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${MACOS_MIN_OS}"
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} ${min_os_flag}"
            )
            ;;
        *)
            echo "[eliza-voice-apple] ERROR: unknown slice '${slice}'" >&2
            exit 1
            ;;
    esac

    echo "[eliza-voice-apple] Configuring ${slice} (arm64, 0 GPL)..."
    rm -rf "${build_dir}" "${stage_dir}"
    mkdir -p "${stage_dir}"
    cmake -S "${LLAMA_SRC}" -B "${build_dir}" \
        "${COMMON_CMAKE_ARGS[@]}" \
        "${extra_args[@]}"

    echo "[eliza-voice-apple] Compiling voice targets for ${slice} (arm64, -j ${JOBS})..."
    cmake --build "${build_dir}" \
        --target kokoro_lib paradee_lib misaki_g2p eliza_voice_classifiers \
        -j "${JOBS}"

    echo "[eliza-voice-apple] Compiling eliza_voice_bridge.cpp for ${slice}..."
    xcrun --sdk "${sdk_name}" clang++ \
        -std=c++17 \
        -O3 \
        -DNDEBUG \
        -fPIC \
        -arch arm64 \
        -isysroot "${sdk_path}" \
        "${min_os_flag}" \
        -DGGML_MAX_NAME=128 \
        -I"${BRIDGE_INC}" \
        -I"${LLAMA_SRC}/ggml/include" \
        -I"${LLAMA_SRC}/tools/kokoro/include" \
        -I"${LLAMA_SRC}/tools/paradee/include" \
        -I"${LLAMA_SRC}/tools/misaki-g2p/include" \
        -I"${LLAMA_SRC}/tools/omnivoice/src/voice-classifiers/vad/include" \
        -c "${BRIDGE_SRC}" \
        -o "${stage_dir}/eliza_voice_bridge.o"

    xcrun ar rcs "${stage_dir}/libeliza_voice_bridge.a" "${stage_dir}/eliza_voice_bridge.o"

    local slice_libs=(
        "${build_dir}/tools/kokoro/libkokoro_lib.a"
        "${build_dir}/tools/paradee/libparadee_lib.a"
        "${build_dir}/tools/misaki-g2p/libmisaki_g2p.a"
        "${build_dir}/tools/omnivoice/libeliza_voice_classifiers.a"
        "${stage_dir}/libeliza_voice_bridge.a"
    )

    for lib in "${slice_libs[@]}"; do
        if [[ ! -f "${lib}" ]]; then
            echo "[eliza-voice-apple] ERROR: expected static archive missing: ${lib}" >&2
            exit 1
        fi
    done

    echo "[eliza-voice-apple] Merging voice static archives for ${slice}..."
    xcrun libtool -static -o "${stage_dir}/libElizaVoice.a" "${slice_libs[@]}"

    verify_slice_hygiene "${stage_dir}/libElizaVoice.a" "${slice}"
}

SLICES=(iphoneos iphonesimulator macos)
for slice in "${SLICES[@]}"; do
    build_slice "${slice}"
done

echo "[eliza-voice-apple] Packaging ${OUT_XCFRAMEWORK}..."
mkdir -p "$(dirname "${OUT_XCFRAMEWORK}")"
rm -rf "${OUT_XCFRAMEWORK}"

xcrun xcodebuild -create-xcframework \
    -library "${BUILD_ROOT}/stage-iphoneos/libElizaVoice.a" \
    -library "${BUILD_ROOT}/stage-iphonesimulator/libElizaVoice.a" \
    -library "${BUILD_ROOT}/stage-macos/libElizaVoice.a" \
    -output "${OUT_XCFRAMEWORK}"

# Invalidate any cached SwiftPM manifest evaluation so Package.swift picks up the new XCFramework.
rm -rf "${IOS_PKG_DIR}/.build"

echo "[eliza-voice-apple] Built ${OUT_XCFRAMEWORK}:"
du -sh "${OUT_XCFRAMEWORK}" "${OUT_XCFRAMEWORK}"/*/libElizaVoice.a
