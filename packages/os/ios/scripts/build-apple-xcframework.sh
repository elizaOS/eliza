#!/usr/bin/env bash
# Reproducible Apple Metal XCFramework builder for ElizaLocalInference.
#
# Reads the pinned elizaOS/llama.cpp repository and commit from:
#   packages/os/android/local-inference/engine.lock.json
# so iOS, macOS, and Android/AOSP share the exact same inference engine commit.
#
# Usage:
#   ./scripts/build-apple-xcframework.sh
#
# Optional environment overrides:
#   ELIZA_LLAMA_SRC             Path to an existing elizaOS/llama.cpp checkout
#   ELIZA_LLAMA_ALLOW_UNPINNED  Set to 1 to skip exact commit verification on ELIZA_LLAMA_SRC
#   ELIZA_LLAMA_BUILD_ROOT      Scratch build directory (default: /tmp/eliza-llama-apple-build)
#   ELIZA_LLAMA_JOBS            Parallel build jobs (default: hw.logicalcpu)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_PKG_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCK_FILE="$(cd "${IOS_PKG_DIR}/../android/local-inference" && pwd)/engine.lock.json"
OUT_XCFRAMEWORK="${IOS_PKG_DIR}/Artifacts/ElizaLlama.xcframework"
BUILD_ROOT="${ELIZA_LLAMA_BUILD_ROOT:-/tmp/eliza-llama-apple-build}"
JOBS="${ELIZA_LLAMA_JOBS:-$(sysctl -n hw.logicalcpu)}"

IOS_MIN_OS="17.0"
MACOS_MIN_OS="14.0"

if [[ ! -f "${LOCK_FILE}" ]]; then
    echo "[eliza-llama-apple] ERROR: engine.lock.json not found at ${LOCK_FILE}" >&2
    exit 1
fi

for tool in cmake ninja xcrun xcodebuild node git; do
    if ! command -v "${tool}" >/dev/null 2>&1; then
        echo "[eliza-llama-apple] ERROR: required tool '${tool}' not found in PATH" >&2
        exit 1
    fi
done

ENGINE_REPO="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).engine.repository' "${LOCK_FILE}")"
ENGINE_COMMIT="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).engine.commit' "${LOCK_FILE}")"

echo "[eliza-llama-apple] Pinned engine: ${ENGINE_REPO} @ ${ENGINE_COMMIT}"
echo "[eliza-llama-apple] Build root:    ${BUILD_ROOT}"
echo "[eliza-llama-apple] Output:        ${OUT_XCFRAMEWORK}"

mkdir -p "${BUILD_ROOT}"

if [[ -n "${ELIZA_LLAMA_SRC:-}" ]]; then
    LLAMA_SRC="$(cd "${ELIZA_LLAMA_SRC}" && pwd)"
    if [[ ! -f "${LLAMA_SRC}/CMakeLists.txt" ]]; then
        echo "[eliza-llama-apple] ERROR: ELIZA_LLAMA_SRC=${LLAMA_SRC} does not contain CMakeLists.txt" >&2
        exit 1
    fi
    if [[ "${ELIZA_LLAMA_ALLOW_UNPINNED:-0}" != "1" ]]; then
        HEAD_SHA="$(git -C "${LLAMA_SRC}" rev-parse HEAD)"
        if [[ "${HEAD_SHA}" != "${ENGINE_COMMIT}" ]]; then
            echo "[eliza-llama-apple] ERROR: ELIZA_LLAMA_SRC is at ${HEAD_SHA}, expected ${ENGINE_COMMIT}" >&2
            exit 1
        fi
    fi
else
    LLAMA_SRC="${BUILD_ROOT}/llama.cpp"
    if [[ -d "${LLAMA_SRC}/.git" ]]; then
        HEAD_SHA="$(git -C "${LLAMA_SRC}" rev-parse HEAD 2>/dev/null || true)"
        if [[ "${HEAD_SHA}" != "${ENGINE_COMMIT}" ]]; then
            echo "[eliza-llama-apple] Updating ${LLAMA_SRC} to ${ENGINE_COMMIT}..."
            git -C "${LLAMA_SRC}" remote set-url origin "${ENGINE_REPO}"
            git -C "${LLAMA_SRC}" fetch --depth 1 origin "${ENGINE_COMMIT}"
            git -C "${LLAMA_SRC}" checkout -q --force FETCH_HEAD
        else
            echo "[eliza-llama-apple] Reusing pinned checkout at ${LLAMA_SRC}"
        fi
    else
        echo "[eliza-llama-apple] Cloning ${ENGINE_REPO} @ ${ENGINE_COMMIT}..."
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
    -DGGML_METAL=ON
    -DGGML_METAL_EMBED_LIBRARY=ON
    -DGGML_METAL_STD=metal3.1
    -DGGML_BLAS_DEFAULT=ON
    -DGGML_NATIVE=OFF
    -DGGML_OPENMP=OFF
    -DGGML_CCACHE=OFF
)

prepare_headers() {
    local dest="$1"
    rm -rf "${dest}"
    mkdir -p "${dest}"

    cp "${LLAMA_SRC}/include/llama.h"             "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml.h"         "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-alloc.h"   "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-backend.h" "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-blas.h"    "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-cpu.h"     "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-metal.h"   "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/ggml-opt.h"     "${dest}/"
    cp "${LLAMA_SRC}/ggml/include/gguf.h"         "${dest}/"

    cat > "${dest}/eliza_llama.h" << 'EOF'
#ifndef ELIZA_LLAMA_UMBRELLA_H
#define ELIZA_LLAMA_UMBRELLA_H

#include "ggml.h"
#include "ggml-alloc.h"
#include "ggml-backend.h"
#include "ggml-blas.h"
#include "ggml-cpu.h"
#include "ggml-metal.h"
#include "ggml-opt.h"
#include "gguf.h"
#include "llama.h"

#endif
EOF

    cat > "${dest}/module.modulemap" << 'EOF'
module ElizaLlama {
    umbrella header "eliza_llama.h"
    export *

    link "c++"
    link framework "Accelerate"
    link framework "Foundation"
    link framework "Metal"
    link framework "MetalKit"
}
EOF
}

combine_slice_libs() {
    local build_dir="$1"
    local out_lib="$2"

    local candidate_libs=(
        "${build_dir}/src/libllama.a"
        "${build_dir}/ggml/src/libggml.a"
        "${build_dir}/ggml/src/libggml-base.a"
        "${build_dir}/ggml/src/libggml-cpu.a"
        "${build_dir}/ggml/src/ggml-metal/libggml-metal.a"
        "${build_dir}/ggml/src/ggml-blas/libggml-blas.a"
        "${build_dir}/vendor/hash/libvendor-hash.a"
    )

    local libs=()
    for lib in "${candidate_libs[@]}"; do
        if [[ -f "${lib}" ]]; then
            libs+=("${lib}")
        fi
    done

    if [[ "${#libs[@]}" -lt 5 ]]; then
        echo "[eliza-llama-apple] ERROR: expected static libraries missing under ${build_dir}" >&2
        printf '  found: %s\n' "${libs[@]}" >&2
        exit 1
    fi

    mkdir -p "$(dirname "${out_lib}")"
    rm -f "${out_lib}"
    xcrun libtool -static -o "${out_lib}" "${libs[@]}"
}

build_slice() {
    local slice="$1"
    local build_dir="${BUILD_ROOT}/build-${slice}"
    local stage_dir="${BUILD_ROOT}/stage-${slice}"
    local extra_args=()

    case "${slice}" in
        iphoneos)
            local sdk_path
            sdk_path="$(xcrun --sdk iphoneos --show-sdk-path)"
            extra_args=(
                -DCMAKE_SYSTEM_NAME=iOS
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${IOS_MIN_OS}"
                -DGGML_METAL_TARGET_OS=ios
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} -mios-version-min=${IOS_MIN_OS}"
            )
            ;;
        iphonesimulator)
            local sdk_path
            sdk_path="$(xcrun --sdk iphonesimulator --show-sdk-path)"
            extra_args=(
                -DCMAKE_SYSTEM_NAME=iOS
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${IOS_MIN_OS}"
                -DGGML_METAL_TARGET_OS=ios
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} -mios-simulator-version-min=${IOS_MIN_OS}"
            )
            ;;
        macos)
            local sdk_path
            sdk_path="$(xcrun --sdk macosx --show-sdk-path)"
            extra_args=(
                -DCMAKE_OSX_SYSROOT="${sdk_path}"
                -DCMAKE_OSX_ARCHITECTURES=arm64
                -DCMAKE_OSX_DEPLOYMENT_TARGET="${MACOS_MIN_OS}"
                -DGGML_METAL_TARGET_OS=macos
                -DCMAKE_C_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_CXX_FLAGS="${COMMON_FLAGS}"
                -DCMAKE_ASM_FLAGS="-arch arm64 -isysroot ${sdk_path} -mmacosx-version-min=${MACOS_MIN_OS}"
            )
            ;;
        *)
            echo "[eliza-llama-apple] ERROR: unknown slice '${slice}'" >&2
            exit 1
            ;;
    esac

    echo "[eliza-llama-apple] Configuring ${slice} (arm64)..."
    rm -rf "${build_dir}" "${stage_dir}"
    cmake -S "${LLAMA_SRC}" -B "${build_dir}" \
        "${COMMON_CMAKE_ARGS[@]}" \
        "${extra_args[@]}"

    echo "[eliza-llama-apple] Compiling ${slice} (arm64, -j ${JOBS})..."
    cmake --build "${build_dir}" --target llama -j "${JOBS}"

    echo "[eliza-llama-apple] Combining static archives for ${slice}..."
    combine_slice_libs "${build_dir}" "${stage_dir}/libElizaLlama.a"
    prepare_headers "${stage_dir}/headers"
}

SLICES=(iphoneos iphonesimulator macos)
for slice in "${SLICES[@]}"; do
    build_slice "${slice}"
done

echo "[eliza-llama-apple] Packaging ${OUT_XCFRAMEWORK}..."
mkdir -p "$(dirname "${OUT_XCFRAMEWORK}")"
rm -rf "${OUT_XCFRAMEWORK}"

xcrun xcodebuild -create-xcframework \
    -library "${BUILD_ROOT}/stage-iphoneos/libElizaLlama.a" \
    -headers "${BUILD_ROOT}/stage-iphoneos/headers" \
    -library "${BUILD_ROOT}/stage-iphonesimulator/libElizaLlama.a" \
    -headers "${BUILD_ROOT}/stage-iphonesimulator/headers" \
    -library "${BUILD_ROOT}/stage-macos/libElizaLlama.a" \
    -headers "${BUILD_ROOT}/stage-macos/headers" \
    -output "${OUT_XCFRAMEWORK}"

# Invalidate any cached SwiftPM manifest evaluation so Package.swift picks up the new XCFramework.
rm -rf "${IOS_PKG_DIR}/.build"

echo "[eliza-llama-apple] Built ${OUT_XCFRAMEWORK}:"
du -sh "${OUT_XCFRAMEWORK}" "${OUT_XCFRAMEWORK}"/*/libElizaLlama.a
