// Argument parsing and per-build flags for stage-elizavoice-lib.ts, kept free
// of side effects so tests can check them without an NDK.

import path from "node:path";

/** Version script for --ffi-exports-only: eliza_inference_* global, rest local. */
export const FFI_EXPORTS_VERSION_SCRIPT =
  "{\n  global:\n    eliza_inference_*;\n  local:\n    *;\n};\n";

/**
 * Parses stage-elizavoice-lib.ts arguments. Throws with the message the script
 * prints on a bad argument.
 *
 * @param {string[]} argv
 * @returns {{abi: string, out: string, espeakDir: string, ffiExportsOnly: boolean}}
 */
export function buildFlagText(value) {
  return String(value).replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim();
}

export function abiText(value) {
  const plain = buildFlagText(value).toLowerCase();
  if (plain === "arm64_v8a" || plain === "arm64-v8a") return "arm64-v8a";
  if (plain === "x86_64" || plain === "x86-64") return "x86_64";
  return plain;
}

export function parseStageElizaVoiceArgs(argv) {
  const out = {
    abi: "arm64-v8a",
    out: "",
    espeakDir: "",
    ffiExportsOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = buildFlagText(argv[i]);
    const eq = raw.indexOf("=");
    const flag = (eq === -1 ? raw : raw.slice(0, eq)).toLowerCase().replace(/_/g, "-");
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const value = () => {
      const plain = buildFlagText(inline ?? argv[++i] ?? "");
      if (!plain) throw new Error(`missing value for ${flag}`);
      return plain;
    };
    if (flag === "--abi") out.abi = abiText(value());
    else if (flag === "--out") out.out = path.resolve(value());
    else if (flag === "--espeak-dir")
      out.espeakDir = path.resolve(value());
    else if (flag === "--ffi-exports-only") out.ffiExportsOnly = inline === undefined || buildFlagText(inline).toLowerCase() !== "false";
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return out;
}

/**
 * Build directory and the CMake flags that differ between builds.
 * --ffi-exports-only gets its own build directory, per-function and per-data
 * sections, --gc-sections and the version script, so the linker can drop what
 * the FFI never reaches. The default build only sets 16 KiB page alignment.
 *
 * @param {{abi: string, ffiExportsOnly: boolean, cacheRoot: string}} opts
 * @returns {{buildDir: string, versionScript: string | null, configureFlags: string[]}}
 */
export function elizaVoiceBuildFlags({
  abi: rawAbi,
  ffiExportsOnly: rawFfiExportsOnly,
  cacheRoot,
}) {
  const abi = abiText(rawAbi);
  const ffiExportsOnly = rawFfiExportsOnly === true || buildFlagText(rawFfiExportsOnly).toLowerCase() === "true";
  const buildDir = path.join(
    buildFlagText(cacheRoot),
    ffiExportsOnly ? `${abi}-ffi-exports` : abi,
  );
  const linker = ["-Wl,-z,max-page-size=16384"];
  const configureFlags = [];
  let versionScript = null;
  if (ffiExportsOnly) {
    versionScript = path.join(buildDir, "eliza-inference-exports.map");
    linker.push("-Wl,--gc-sections", `-Wl,--version-script=${versionScript}`);
    configureFlags.push(
      "-DCMAKE_C_FLAGS=-ffunction-sections -fdata-sections",
      "-DCMAKE_CXX_FLAGS=-ffunction-sections -fdata-sections",
    );
  }
  // 16 KiB page alignment for Android 15+ devices.
  configureFlags.push(`-DCMAKE_SHARED_LINKER_FLAGS=${linker.join(" ")}`);
  return { buildDir, versionScript, configureFlags };
}
