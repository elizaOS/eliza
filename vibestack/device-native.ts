import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** What serving the app on this computer's networks lets others do. */
export const EXPOSURE = "Anyone on this network can open this server and read the project's files through it while it runs.";

export type NativeMode = "capacitor" | "tauri" | "uniffi" | "web";
export type NativePlatform = "ios" | "android" | "desktop";
export type NativeDeviceErrorCode =
  | "NO_CONFIG"
  | "UNSUPPORTED_OS"
  | "EXPOSURE_REFUSED"
  | "UNSUPPORTED_MODE"
  | "COMMAND_FAILED"
  | "INVALID_OPTION";

export class NativeDeviceError extends Error {
  readonly code: NativeDeviceErrorCode;

  constructor(code: NativeDeviceErrorCode, message: string) {
    super(message);
    this.name = "NativeDeviceError";
    this.code = code;
  }
}

export interface NativeCommandStep {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly shell: false;
}

export interface NativeDevicePlan {
  readonly mode: Exclude<NativeMode, "web">;
  readonly platform: NativePlatform;
  readonly appDir: string;
  readonly serverUrl?: string;
  readonly steps: readonly NativeCommandStep[];
  readonly ephemeralConfigPath?: string;
  readonly ephemeralConfig?: Readonly<Record<string, unknown>>;
  readonly depsHash?: string;
  readonly depsHashPath?: string;
  readonly warning?: string;
}

export interface CapacitorDevOptions {
  readonly appDir: string;
  readonly platform: "ios" | "android";
  readonly serverUrl: string;
  readonly host?: string;
  readonly target?: string;
  readonly allowExposure?: boolean;
  readonly cacheDir?: string;
  readonly capBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export interface TauriDevOptions {
  readonly appDir: string;
  readonly platform?: NativePlatform;
  readonly target?: string;
  readonly ports?: readonly number[];
  readonly adbBin?: string;
  readonly cargoBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export interface UniffiDevOptions {
  readonly appDir: string;
  readonly platform: "ios" | "android";
  readonly target?: string;
  readonly scheme?: string;
  readonly bundleId?: string;
  readonly androidActivity?: string;
  readonly libraryName?: string;
  readonly crateDir?: string;
  readonly cargoBin?: string;
  readonly adbBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export interface NativeStepResult {
  readonly step: NativeCommandStep;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type NativeCommandExecutor = (
  step: NativeCommandStep,
) => Promise<Omit<NativeStepResult, "step">>;

export interface NativeRunOptions {
  readonly appDir: string;
  readonly mode?: NativeMode;
  readonly platform?: NativePlatform;
  readonly serverUrl?: string;
  readonly host?: string;
  readonly target?: string;
  readonly ports?: readonly number[];
  readonly allowExposure?: boolean;
  readonly cacheDir?: string;
  readonly capBin?: string;
  readonly cargoBin?: string;
  readonly adbBin?: string;
  readonly scheme?: string;
  readonly bundleId?: string;
  readonly androidActivity?: string;
  readonly libraryName?: string;
  readonly crateDir?: string;
  readonly runtimePlatform?: NodeJS.Platform;
  readonly executor?: NativeCommandExecutor;
}

export interface NativeRunResult {
  readonly mode: Exclude<NativeMode, "web">;
  readonly platform: NativePlatform;
  readonly plan: NativeDevicePlan;
  readonly results: readonly NativeStepResult[];
  readonly cleanedEphemeralConfig: boolean;
}

const CAPACITOR_CONFIG_FILES = [
  "capacitor.config.ts",
  "capacitor.config.js",
  "capacitor.config.mjs",
  "capacitor.config.cjs",
  "capacitor.config.json",
] as const;

const EPHEMERAL_CAP_CONFIG = "capacitor.dev.config.json";
const CAP_DEPS_HASH_FILE = "capacitor.deps.sha256";
const CLEANUP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const MAX_EXEC_BUFFER = 16 * 1024 * 1024;

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findCapacitorConfig(appDir: string): string | undefined {
  for (const name of CAPACITOR_CONFIG_FILES) {
    const candidate = path.join(appDir, name);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

function findTauriConfig(appDir: string): string | undefined {
  for (const rel of [path.join("src-tauri", "tauri.conf.json"), "tauri.conf.json"]) {
    const candidate = path.join(appDir, rel);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

function hasUdlInSrc(dir: string): boolean {
  const srcDir = path.join(dir, "src");
  if (!isDir(srcDir)) return false;
  try {
    return fs.readdirSync(srcDir).some((entry) => entry.endsWith(".udl") && isFile(path.join(srcDir, entry)));
  } catch {
    return false;
  }
}

function readCargoTomlText(dir: string): string | undefined {
  const cargoToml = path.join(dir, "Cargo.toml");
  if (!isFile(cargoToml)) return undefined;
  try {
    return fs.readFileSync(cargoToml, "utf8");
  } catch {
    return undefined;
  }
}

function cargoHasPackageSection(dir: string): boolean {
  const text = readCargoTomlText(dir);
  return Boolean(text && /^\s*\[package\]/m.test(text));
}

function cargoHasUniffiDep(dir: string): boolean {
  const text = readCargoTomlText(dir);
  return Boolean(text && /^\s*uniffi\s*=/m.test(text));
}

export function cargoHasUniffiFeature(dir: string): boolean {
  const text = readCargoTomlText(dir);
  if (!text) return false;
  const featuresBlock = /\[features\][\s\S]*?(?:\n\[|$)/.exec(text)?.[0];
  return Boolean(featuresBlock && /^\s*uniffi\s*=/m.test(featuresBlock));
}

export function cargoTargetWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu, "").trim().length > 0;
}

function resolveUniffiTargetBase(crateDir: string, appDir: string): string {
  const envTarget = process.env.CARGO_TARGET_DIR?.trim();
  if (envTarget && cargoTargetWritten(envTarget)) {
    return path.isAbsolute(envTarget)
      ? envTarget
      : (path.relative(crateDir, path.resolve(crateDir, envTarget)) || "target");
  }
  if (crateDir !== appDir) {
    const rootToml = readCargoTomlText(appDir);
    if (rootToml && /^\s*\[workspace\]/m.test(rootToml)) {
      return path.relative(crateDir, path.join(appDir, "target")) || "target";
    }
  }
  return "target";
}

export function findUniffiCrateDir(appDir: string): string | undefined {
  const hasRootToml = isFile(path.join(appDir, "uniffi.toml"));
  if (hasUdlInSrc(appDir) || (hasRootToml && cargoHasPackageSection(appDir))) return appDir;
  const cratesDir = path.join(appDir, "crates");
  if (isDir(cratesDir)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cratesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const sorted = entries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      const crateDir = path.join(cratesDir, entry.name);
      if (isFile(path.join(crateDir, "uniffi.toml")) || hasUdlInSrc(crateDir)) return crateDir;
    }
    if (hasRootToml) {
      for (const entry of sorted) {
        const crateDir = path.join(cratesDir, entry.name);
        if (cargoHasUniffiDep(crateDir)) return crateDir;
      }
      for (const entry of sorted) {
        const crateDir = path.join(cratesDir, entry.name);
        if (cargoHasPackageSection(crateDir)) return crateDir;
      }
    }
  }
  if (hasRootToml) return appDir;
  return undefined;
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readCargoLibName(crateDir: string): string | undefined {
  const cargoToml = path.join(crateDir, "Cargo.toml");
  if (!isFile(cargoToml)) return undefined;
  try {
    const text = fs.readFileSync(cargoToml, "utf8");
    const libBlock = /\[lib\][\s\S]*?(?:\n\[|$)/.exec(text)?.[0];
    const libName = libBlock ? /^\s*name\s*=\s*"([^"]+)"/m.exec(libBlock)?.[1] : undefined;
    if (libName) return libName.replaceAll("-", "_");
    const pkgBlock = /\[package\][\s\S]*?(?:\n\[|$)/.exec(text)?.[0];
    const pkgName = pkgBlock ? /^\s*name\s*=\s*"([^"]+)"/m.exec(pkgBlock)?.[1] : undefined;
    return pkgName ? pkgName.replaceAll("-", "_") : undefined;
  } catch {
    return undefined;
  }
}

function normalizeHost(raw: string): string {
  return raw.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

export function detectNativeMode(appDir: string): NativeMode {
  const resolved = path.resolve(appDir);
  if (findCapacitorConfig(resolved) !== undefined) return "capacitor";
  if (findTauriConfig(resolved) !== undefined) return "tauri";
  if (findUniffiCrateDir(resolved) !== undefined) return "uniffi";
  return "web";
}

function isCapacitorPluginDep(name: string): boolean {
  return name.startsWith("@capacitor/")
    || name.startsWith("@capacitor-community/")
    || name.startsWith("@capgo/")
    || name.startsWith("capacitor-")
    || name.includes("capacitor-plugin");
}

export function capacitorDepsHash(appDir: string): string {
  const pkg = readJsonObject(path.join(path.resolve(appDir), "package.json"));
  const entries = new Map<string, string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
    const section = pkg?.[field];
    if (typeof section !== "object" || section === null || Array.isArray(section)) continue;
    for (const [dep, version] of Object.entries(section as Record<string, unknown>)) {
      if (isCapacitorPluginDep(dep) && typeof version === "string") {
        entries.set(`${field}:${dep}`, version);
      }
    }
  }
  const canonical = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function readCachedHash(hashPath: string): string | undefined {
  try {
    return fs.readFileSync(hashPath, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function planCapacitorDev(opts: CapacitorDevOptions): NativeDevicePlan {
  const appDir = path.resolve(opts.appDir);
  const configFile = findCapacitorConfig(appDir);
  if (configFile === undefined) {
    throw new NativeDeviceError(
      "NO_CONFIG",
      `No Capacitor config (capacitor.config.{ts,js,json}) found in ${appDir}.`,
    );
  }

  const runtimePlatform = opts.runtimePlatform ?? process.platform;
  if (opts.platform === "ios" && runtimePlatform !== "darwin") {
    throw new NativeDeviceError("UNSUPPORTED_OS", "Capacitor --ios requires macOS with Xcode.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.serverUrl);
  } catch {
    throw new NativeDeviceError("INVALID_OPTION", `Invalid Capacitor dev serverUrl: "${opts.serverUrl}".`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new NativeDeviceError("INVALID_OPTION", `Capacitor dev serverUrl must use http or https, got "${opts.serverUrl}".`);
  }

  const checkedHosts = [parsedUrl.hostname, ...(opts.host !== undefined ? [opts.host] : [])];
  const exposedHost = checkedHosts.find((candidate) => !isLoopbackHost(candidate));
  if (exposedHost !== undefined && opts.allowExposure !== true) {
    throw new NativeDeviceError(
      "EXPOSURE_REFUSED",
      `Refusing non-loopback Capacitor dev host "${exposedHost}" without allowExposure: true. ${EXPOSURE}`,
    );
  }

  const cacheDir = path.resolve(opts.cacheDir ?? path.join(appDir, ".cache"));
  const ephemeralConfigPath = path.join(cacheDir, EPHEMERAL_CAP_CONFIG);
  const baseConfig = configFile.endsWith(".json") ? (readJsonObject(configFile) ?? {}) : {};
  const existingServer = typeof baseConfig.server === "object" && baseConfig.server !== null && !Array.isArray(baseConfig.server)
    ? (baseConfig.server as Record<string, unknown>)
    : {};
  const ephemeralConfig: Record<string, unknown> = {
    ...baseConfig,
    server: {
      ...existingServer,
      url: opts.serverUrl,
      cleartext: true,
    },
  };

  const depsHash = capacitorDepsHash(appDir);
  const depsHashPath = path.join(cacheDir, CAP_DEPS_HASH_FILE);
  const previousHash = readCachedHash(depsHashPath);
  const needsSync = previousHash === undefined || previousHash !== depsHash;

  const capBin = opts.capBin ?? "cap";
  const stepEnv: Record<string, string> = {
    VIBESTACK_CAP_DEV_URL: opts.serverUrl,
    VIBESTACK_CAP_DEV_CONFIG: ephemeralConfigPath,
  };

  const syncOrCopyStep: NativeCommandStep = {
    label: needsSync ? `capacitor sync (${opts.platform})` : `capacitor copy (${opts.platform})`,
    command: capBin,
    args: [needsSync ? "sync" : "copy", opts.platform],
    cwd: appDir,
    env: stepEnv,
    shell: false,
  };

  const runArgs = ["run", opts.platform, "--no-sync", ...(opts.target ? ["--target", opts.target] : [])];
  const runStep: NativeCommandStep = {
    label: `capacitor run (${opts.platform})`,
    command: capBin,
    args: runArgs,
    cwd: appDir,
    env: stepEnv,
    shell: false,
  };

  return {
    mode: "capacitor",
    platform: opts.platform,
    appDir,
    serverUrl: opts.serverUrl,
    steps: [syncOrCopyStep, runStep],
    ephemeralConfigPath,
    ephemeralConfig,
    depsHash,
    depsHashPath,
    ...(exposedHost !== undefined ? { warning: EXPOSURE } : {}),
  };
}

function requireTauriContext(
  rawAppDir: string,
  rawPlatform: NativePlatform | undefined,
  rawRuntimePlatform: NodeJS.Platform | undefined,
  iosMessage: string,
): { appDir: string; platform: NativePlatform } {
  const appDir = path.resolve(rawAppDir);
  if (findTauriConfig(appDir) === undefined) {
    throw new NativeDeviceError("NO_CONFIG", `No Tauri config (src-tauri/tauri.conf.json) found in ${appDir}.`);
  }
  const platform: NativePlatform = rawPlatform ?? "desktop";
  if (platform === "ios" && (rawRuntimePlatform ?? process.platform) !== "darwin") {
    throw new NativeDeviceError("UNSUPPORTED_OS", iosMessage);
  }
  return { appDir, platform };
}

function requireUniffiContext(
  rawAppDir: string,
  rawCrateDir: string | undefined,
  platform: "ios" | "android",
  rawRuntimePlatform: NodeJS.Platform | undefined,
  rawLibraryName: string | undefined,
  iosMessage: string,
): { appDir: string; detectedCrateDir: string; libName: string } {
  const appDir = path.resolve(rawAppDir);
  const detectedCrateDir = rawCrateDir ? path.resolve(appDir, rawCrateDir) : findUniffiCrateDir(appDir);
  if (detectedCrateDir === undefined) {
    throw new NativeDeviceError(
      "NO_CONFIG",
      `No UniFFI configuration (uniffi.toml or crates/*/src/*.udl) found in ${appDir}.`,
    );
  }
  if (platform === "ios" && (rawRuntimePlatform ?? process.platform) !== "darwin") {
    throw new NativeDeviceError("UNSUPPORTED_OS", iosMessage);
  }
  const libName = rawLibraryName ?? readCargoLibName(detectedCrateDir) ?? "core";
  return { appDir, detectedCrateDir, libName };
}

function uniffiAndroidDirs(appDir: string): { androidDir: string; jniLibsDir: string; kotlinOutDir: string } {
  const androidDir = path.join(appDir, "android");
  return {
    androidDir,
    jniLibsDir: path.join(androidDir, "app", "src", "main", "jniLibs"),
    kotlinOutDir: path.join(androidDir, "app", "src", "main", "java", "generated"),
  };
}

function uniffiBindgenStep(
  label: string,
  cargoBin: string,
  detectedCrateDir: string,
  libraryPath: string,
  language: "swift" | "kotlin",
  outDir: string,
): NativeCommandStep {
  return {
    label,
    command: cargoBin,
    args: ["run", "--bin", "uniffi-bindgen", "--", "generate", "--library", libraryPath, "--language", language, "--out-dir", outDir],
    cwd: detectedCrateDir,
    shell: false,
  };
}

export function planTauriDev(opts: TauriDevOptions): NativeDevicePlan {
  const { appDir, platform } = requireTauriContext(
    opts.appDir,
    opts.platform,
    opts.runtimePlatform,
    "Tauri --ios requires macOS with Xcode.",
  );

  const cargoBin = opts.cargoBin ?? "cargo";
  const adbBin = opts.adbBin ?? "adb";
  const steps: NativeCommandStep[] = [];

  if (platform === "desktop") {
    steps.push({
      label: "tauri dev (desktop)",
      command: cargoBin,
      args: ["tauri", "dev"],
      cwd: appDir,
      shell: false,
    });
  } else if (platform === "ios") {
    steps.push({
      label: "tauri ios dev",
      command: cargoBin,
      args: ["tauri", "ios", "dev", ...(opts.target ? [opts.target] : [])],
      cwd: appDir,
      shell: false,
    });
  } else {
    for (const port of opts.ports ?? []) {
      steps.push({
        label: `adb reverse tcp:${String(port)}`,
        command: adbBin,
        args: [
          ...(opts.target ? ["-s", opts.target] : []),
          "reverse",
          `tcp:${String(port)}`,
          `tcp:${String(port)}`,
        ],
        cwd: appDir,
        shell: false,
      });
    }
    steps.push({
      label: "tauri android dev",
      command: cargoBin,
      args: ["tauri", "android", "dev", ...(opts.target ? [opts.target] : [])],
      cwd: appDir,
      shell: false,
    });
  }

  return {
    mode: "tauri",
    platform,
    appDir,
    steps,
  };
}

export function planUniffiDev(opts: UniffiDevOptions): NativeDevicePlan {
  const { appDir, detectedCrateDir, libName } = requireUniffiContext(
    opts.appDir,
    opts.crateDir,
    opts.platform,
    opts.runtimePlatform,
    opts.libraryName,
    "UniFFI --ios requires macOS with Xcode.",
  );

  const cargoBin = opts.cargoBin ?? "cargo";
  const adbBin = opts.adbBin ?? "adb";
  const featureArgs = cargoHasUniffiFeature(detectedCrateDir) ? ["--features", "uniffi"] : [];
  const targetBase = resolveUniffiTargetBase(detectedCrateDir, appDir);
  const steps: NativeCommandStep[] = [];

  if (opts.platform === "ios") {
    const scheme = opts.scheme ?? "App";
    const bundleId = opts.bundleId ?? "dev.vibestack.app";
    const simulator = opts.target ?? "booted";
    const derivedData = path.join(".cache", "ios-build");
    const destination = simulator === "booted"
      ? "platform=iOS Simulator,name=iPhone 16"
      : `platform=iOS Simulator,id=${simulator}`;

    steps.push(
      {
        label: "cargo build (ios-sim)",
        command: cargoBin,
        args: ["build", ...featureArgs, "--target", "aarch64-apple-ios-sim"],
        cwd: detectedCrateDir,
        shell: false,
      },
      uniffiBindgenStep(
        "uniffi-bindgen (swift)",
        cargoBin,
        detectedCrateDir,
        path.join(targetBase, "aarch64-apple-ios-sim", "debug", `lib${libName}.a`),
        "swift",
        path.join(appDir, "ios", "Generated"),
      ),
      {
        label: "xcodebuild (ios-sim)",
        command: "xcodebuild",
        args: ["-scheme", scheme, "-destination", destination, "-derivedDataPath", derivedData, "build"],
        cwd: path.join(appDir, "ios"),
        shell: false,
      },
      {
        label: "simctl install",
        command: "xcrun",
        args: [
          "simctl",
          "install",
          simulator,
          path.join(appDir, "ios", derivedData, "Build", "Products", "Debug-iphonesimulator", `${scheme}.app`),
        ],
        cwd: appDir,
        shell: false,
      },
      {
        label: "simctl launch",
        command: "xcrun",
        args: ["simctl", "launch", simulator, bundleId],
        cwd: appDir,
        shell: false,
      },
    );
  } else {
    const { androidDir, jniLibsDir, kotlinOutDir } = uniffiAndroidDirs(appDir);
    const activity = opts.androidActivity ?? "dev.vibestack.app/.MainActivity";

    steps.push(
      {
        label: "cargo ndk build (android)",
        command: cargoBin,
        args: ["ndk", "-t", "arm64-v8a", "-t", "x86_64", "-o", jniLibsDir, "build", ...featureArgs],
        cwd: detectedCrateDir,
        shell: false,
      },
      uniffiBindgenStep(
        "uniffi-bindgen (kotlin)",
        cargoBin,
        detectedCrateDir,
        path.join(jniLibsDir, "arm64-v8a", `lib${libName}.so`),
        "kotlin",
        kotlinOutDir,
      ),
      {
        label: "gradlew installDebug",
        command: "./gradlew",
        args: [":app:installDebug"],
        cwd: androidDir,
        shell: false,
      },
      {
        label: "adb start activity",
        command: adbBin,
        args: [
          ...(opts.target ? ["-s", opts.target] : []),
          "shell",
          "am",
          "start",
          "-n",
          activity,
        ],
        cwd: appDir,
        shell: false,
      },
    );
  }

  return {
    mode: "uniffi",
    platform: opts.platform,
    appDir,
    steps,
  };
}

export interface CapacitorReleaseOptions {
  readonly appDir: string;
  readonly platform?: "ios" | "android";
  readonly capBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export function planCapacitorRelease(opts: CapacitorReleaseOptions): NativeDevicePlan {
  const appDir = path.resolve(opts.appDir);
  if (findCapacitorConfig(appDir) === undefined) {
    throw new NativeDeviceError(
      "NO_CONFIG",
      `No Capacitor config (capacitor.config.{ts,js,json}) found in ${appDir}.`,
    );
  }
  const runtimePlatform = opts.runtimePlatform ?? process.platform;
  if (opts.platform === "ios" && runtimePlatform !== "darwin") {
    throw new NativeDeviceError("UNSUPPORTED_OS", "Capacitor --ios release requires macOS with Xcode.");
  }
  const capBin = opts.capBin ?? "cap";
  const syncArgs = opts.platform ? ["sync", opts.platform] : ["sync"];
  return {
    mode: "capacitor",
    platform: opts.platform ?? "desktop",
    appDir,
    steps: [
      {
        label: opts.platform ? `capacitor sync (${opts.platform}, production)` : "capacitor sync (production)",
        command: capBin,
        args: syncArgs,
        cwd: appDir,
        env: { NODE_ENV: "production" },
        shell: false,
      },
    ],
  };
}

export interface TauriReleaseOptions {
  readonly appDir: string;
  readonly platform?: NativePlatform;
  readonly cargoBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export function planTauriRelease(opts: TauriReleaseOptions): NativeDevicePlan {
  const { appDir, platform } = requireTauriContext(
    opts.appDir,
    opts.platform,
    opts.runtimePlatform,
    "Tauri --ios release requires macOS with Xcode.",
  );
  const cargoBin = opts.cargoBin ?? "cargo";
  const args = platform === "desktop" ? ["tauri", "build"]
    : platform === "ios" ? ["tauri", "ios", "build"]
    : ["tauri", "android", "build"];
  return {
    mode: "tauri",
    platform,
    appDir,
    steps: [
      {
        label: `tauri ${platform === "desktop" ? "build" : `${platform} build`}`,
        command: cargoBin,
        args,
        cwd: appDir,
        shell: false,
      },
    ],
  };
}

export interface UniffiReleaseOptions {
  readonly appDir: string;
  readonly platform: "ios" | "android";
  readonly libraryName?: string;
  readonly crateDir?: string;
  readonly cargoBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
}

export function planUniffiRelease(opts: UniffiReleaseOptions): NativeDevicePlan {
  const { appDir, detectedCrateDir, libName } = requireUniffiContext(
    opts.appDir,
    opts.crateDir,
    opts.platform,
    opts.runtimePlatform,
    opts.libraryName,
    "UniFFI --ios release requires macOS with Xcode.",
  );
  const cargoBin = opts.cargoBin ?? "cargo";
  const targetBase = resolveUniffiTargetBase(detectedCrateDir, appDir);
  const steps: NativeCommandStep[] = [];
  if (opts.platform === "ios") {
    const deviceLib = path.join(targetBase, "aarch64-apple-ios", "release", `lib${libName}.a`);
    const simLib = path.join(targetBase, "aarch64-apple-ios-sim", "release", `lib${libName}.a`);
    const headersDir = path.join(appDir, "ios", "Generated");
    steps.push(
      {
        label: "cargo build --release (ios)",
        command: cargoBin,
        args: ["build", "--release", "--features", "uniffi", "--target", "aarch64-apple-ios", "--target", "aarch64-apple-ios-sim"],
        cwd: detectedCrateDir,
        shell: false,
      },
      uniffiBindgenStep("uniffi-bindgen (swift release)", cargoBin, detectedCrateDir, deviceLib, "swift", headersDir),
      {
        label: "xcodebuild -create-xcframework",
        command: "xcodebuild",
        args: [
          "-create-xcframework",
          "-library", path.resolve(detectedCrateDir, deviceLib), "-headers", headersDir,
          "-library", path.resolve(detectedCrateDir, simLib), "-headers", headersDir,
          "-output", path.join(appDir, "dist", `${libName}.xcframework`),
        ],
        cwd: appDir,
        shell: false,
      },
    );
  } else {
    const { androidDir, jniLibsDir, kotlinOutDir } = uniffiAndroidDirs(appDir);
    steps.push(
      {
        label: "cargo ndk build --release (android)",
        command: cargoBin,
        args: ["ndk", "-t", "arm64-v8a", "-t", "x86_64", "-o", jniLibsDir, "build", "--release", "--features", "uniffi"],
        cwd: detectedCrateDir,
        shell: false,
      },
      uniffiBindgenStep(
        "uniffi-bindgen (kotlin release)",
        cargoBin,
        detectedCrateDir,
        path.join(jniLibsDir, "arm64-v8a", `lib${libName}.so`),
        "kotlin",
        kotlinOutDir,
      ),
      {
        label: "gradlew assembleRelease",
        command: "./gradlew",
        args: [":app:assembleRelease"],
        cwd: androidDir,
        shell: false,
      },
    );
  }
  return {
    mode: "uniffi",
    platform: opts.platform,
    appDir,
    steps,
  };
}

export function execNativeStep(step: NativeCommandStep): Promise<Omit<NativeStepResult, "step">> {
  return new Promise((resolve) => {
    execFile(
      step.command,
      step.args,
      {
        cwd: step.cwd,
        env: step.env ? { ...process.env, ...step.env } : process.env,
        encoding: "utf8",
        maxBuffer: MAX_EXEC_BUFFER,
        shell: false,
      },
      (error, stdout, stderr) => {
        const exitCode = error === null
          ? 0
          : typeof error.code === "number"
            ? error.code
            : 1;
        resolve({
          ok: error === null,
          exitCode,
          stdout,
          stderr: stderr || (error?.message ?? ""),
        });
      },
    );
  });
}

function removeFileQuietly(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export async function runNativeDevice(opts: NativeRunOptions): Promise<NativeRunResult> {
  const mode = opts.mode ?? detectNativeMode(opts.appDir);
  if (mode === "web") {
    throw new NativeDeviceError(
      "UNSUPPORTED_MODE",
      `No native app configuration (Capacitor, Tauri, or UniFFI) detected in ${path.resolve(opts.appDir)}.`,
    );
  }

  let plan: NativeDevicePlan;
  if (mode === "capacitor") {
    if (opts.platform !== "ios" && opts.platform !== "android") {
      throw new NativeDeviceError("INVALID_OPTION", "Capacitor dev requires --ios or --android.");
    }
    if (!opts.serverUrl) {
      throw new NativeDeviceError("INVALID_OPTION", "Capacitor dev requires serverUrl.");
    }
    plan = planCapacitorDev({
      appDir: opts.appDir,
      platform: opts.platform,
      serverUrl: opts.serverUrl,
      host: opts.host,
      target: opts.target,
      allowExposure: opts.allowExposure,
      cacheDir: opts.cacheDir,
      capBin: opts.capBin,
      runtimePlatform: opts.runtimePlatform,
    });
  } else if (mode === "tauri") {
    plan = planTauriDev({
      appDir: opts.appDir,
      platform: opts.platform,
      target: opts.target,
      ports: opts.ports,
      adbBin: opts.adbBin,
      cargoBin: opts.cargoBin,
      runtimePlatform: opts.runtimePlatform,
    });
  } else {
    if (opts.platform !== "ios" && opts.platform !== "android") {
      throw new NativeDeviceError("INVALID_OPTION", "UniFFI dev requires --ios or --android.");
    }
    plan = planUniffiDev({
      appDir: opts.appDir,
      platform: opts.platform,
      target: opts.target,
      scheme: opts.scheme,
      bundleId: opts.bundleId,
      androidActivity: opts.androidActivity,
      libraryName: opts.libraryName,
      crateDir: opts.crateDir,
      cargoBin: opts.cargoBin,
      adbBin: opts.adbBin,
      runtimePlatform: opts.runtimePlatform,
    });
  }

  const execute = opts.executor ?? execNativeStep;
  const ephemeralPath = plan.ephemeralConfigPath;
  let cleanedEphemeralConfig = false;

  const cleanupEphemeral = () => {
    if (ephemeralPath !== undefined && removeFileQuietly(ephemeralPath)) {
      cleanedEphemeralConfig = true;
    }
  };
  const onSignal = () => {
    cleanupEphemeral();
  };

  if (ephemeralPath !== undefined && plan.ephemeralConfig !== undefined) {
    fs.mkdirSync(path.dirname(ephemeralPath), { recursive: true });
    fs.writeFileSync(ephemeralPath, `${JSON.stringify(plan.ephemeralConfig, null, 2)}\n`, "utf8");
    for (const signal of CLEANUP_SIGNALS) process.once(signal, onSignal);
  }

  const results: NativeStepResult[] = [];
  try {
    for (const step of plan.steps) {
      const outcome = await execute(step);
      const stepResult: NativeStepResult = { step, ...outcome };
      results.push(stepResult);
      if (!outcome.ok) {
        throw new NativeDeviceError(
          "COMMAND_FAILED",
          `${step.label} (${[step.command, ...step.args].join(" ")}) exited with code ${String(outcome.exitCode)}: ${outcome.stderr.trim()}`,
        );
      }
    }
    if (plan.depsHash !== undefined && plan.depsHashPath !== undefined) {
      fs.mkdirSync(path.dirname(plan.depsHashPath), { recursive: true });
      fs.writeFileSync(plan.depsHashPath, `${plan.depsHash}\n`, "utf8");
    }
  } finally {
    for (const signal of CLEANUP_SIGNALS) process.off(signal, onSignal);
    cleanupEphemeral();
  }

  return {
    mode: plan.mode,
    platform: plan.platform,
    plan,
    results,
    cleanedEphemeralConfig,
  };
}
