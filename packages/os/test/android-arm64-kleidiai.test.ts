import { describe, expect, it } from "vitest";
import {
  ANDROID_ARM64_CPU_ARCH,
  ANDROID_ARM64_CPU_ARCH_I8MM,
  ANDROID_ARM64_KLEIDIAI_SYMBOLS,
  androidArm64SimdCmakeFlags,
  missingKleidiAiSymbols,
} from "../android/local-inference/scripts/build-helpers/arm64-simd.ts";

describe("android arm64 KleidiAI runtime-dispatch build flags", () => {
  it("enables KleidiAI on arm64-v8a while keeping the Pixel 6a safe dotprod+fp16 floor", () => {
    expect(androidArm64SimdCmakeFlags("arm64-v8a", {})).toEqual([
      `-DGGML_CPU_ARM_ARCH=${ANDROID_ARM64_CPU_ARCH}`,
      "-DGGML_USE_DOTPROD=ON",
      "-DGGML_CPU_KLEIDIAI=ON",
    ]);
  });

  it("supports opting out of KleidiAI explicitly and passing a pre-staged source dir", () => {
    expect(
      androidArm64SimdCmakeFlags("arm64-v8a", {
        ELIZA_ANDROID_ARM64_KLEIDIAI: "0",
        ELIZA_ANDROID_KLEIDIAI_DIR: "/cache/kleidiai-src",
      }),
    ).toEqual([
      `-DGGML_CPU_ARM_ARCH=${ANDROID_ARM64_CPU_ARCH}`,
      "-DGGML_USE_DOTPROD=ON",
      "-DGGML_CPU_KLEIDIAI=OFF",
    ]);

    expect(
      androidArm64SimdCmakeFlags("arm64-v8a", {
        ELIZA_ANDROID_KLEIDIAI_DIR: "/cache/kleidiai-src",
      }),
    ).toEqual([
      `-DGGML_CPU_ARM_ARCH=${ANDROID_ARM64_CPU_ARCH}`,
      "-DGGML_USE_DOTPROD=ON",
      "-DGGML_CPU_KLEIDIAI=ON",
      "-DFETCHCONTENT_SOURCE_DIR_KLEIDIAI=/cache/kleidiai-src",
    ]);
  });

  it("preserves explicit i8mm floor opt-in and returns empty flags for x86_64", () => {
    expect(
      androidArm64SimdCmakeFlags("arm64-v8a", {
        ELIZA_ANDROID_ARM64_I8MM: "1",
      }),
    ).toEqual([
      `-DGGML_CPU_ARM_ARCH=${ANDROID_ARM64_CPU_ARCH_I8MM}`,
      "-DGGML_USE_DOTPROD=ON",
      "-DGGML_CPU_KLEIDIAI=ON",
    ]);
    expect(androidArm64SimdCmakeFlags("x86_64", {})).toEqual([]);
  });

  it("verifies required KleidiAI dispatch and Q4_0 microkernel symbols", () => {
    const complete = ANDROID_ARM64_KLEIDIAI_SYMBOLS.map(
      (symbol, index) => `00000000006c18${index}0 t ${symbol}`,
    ).join("\n");
    expect(missingKleidiAiSymbols(complete)).toEqual([]);
    expect(
      missingKleidiAiSymbols("00000000006c1800 t ggml_backend_cpu_kleidiai_buffer_type"),
    ).toEqual([
      "kai_run_matmul_clamp_f32_qsi8d32p4x8_qsi4c32p4x8_16x4_neon_i8mm",
      "kai_run_matmul_clamp_f32_qsi8d32p1x8_qsi4c32p4x8_1x4x32_neon_dotprod",
    ]);
  });
});
