import fs from "node:fs";
import path from "node:path";

export type VibestackMode = "vibelang" | "typescript" | "specs-only";
export type TargetLang = "vibelang" | "ts" | "rust" | "python" | "solidity" | "solana" | "swift" | "kotlin" | "specs-only";
export type TsRuntime = "effect" | "plain";
type OwnerRuntimeDefault = TsRuntime | "legacy-ts";
export type TypesStageMode = "auto" | "vibelang" | "tsc" | "cargo" | "pyright" | "basedpyright" | "ty" | "mypy" | "forge" | "anchor" | "swift" | "kotlin" | "gradle" | "skip";
export type TestsStageMode = "auto" | "vitest" | "cargo" | "pytest" | "forge" | "swift" | "kotlin" | "gradle" | "custom" | "skip";
export type ExploreStageMode = "auto" | "skip";
export type VerifyStageMode = "none" | "kani" | "verus" | "halmos" | "kontrol" | "slither" | "aderyn" | "audit" | "crosshair" | "custom";
export type FormatStageMode = "auto" | "skip";
export type AuditStageMode = "auto" | "skip";

export interface OwnerFacesConfig {
  effect?: boolean;
  store?: boolean;
  react?: boolean;
  uniffi?: boolean;
  hypothesis?: boolean;
  proptest?: boolean;
}

export interface OwnerExploreConfig {
  command?: string;
  url?: string;
  page?: string;
  spec?: string;
  readyPath?: string;
}

export interface OwnerStagesConfig {
  types?: TypesStageMode;
  tests?: TestsStageMode;
  explore?: ExploreStageMode;
  verify?: VerifyStageMode;
  format?: FormatStageMode;
  audit?: AuditStageMode;
}

export type VibestackStagesConfig = OwnerStagesConfig;

export interface DriverConfig {
  command: string;
  timeoutMs?: number;
  cache?: boolean;
  keys?: string[];
  probeRaw?: boolean;
  cwd?: string;
}

export type OwnerDriverEntry = string | DriverConfig;

export interface OwnerTargetConfig {
  dir: string;
  lang?: TargetLang;
  targets?: TargetLang[];
  runtime?: TsRuntime;
  faces?: OwnerFacesConfig;
  stages?: OwnerStagesConfig;
  drivers?: Record<string, OwnerDriverEntry>;
  explore?: OwnerExploreConfig;
  verify?: VerifyStageMode;
  testCommand?: string;
  verifyCommand?: string;
}

export interface VibestackDefaultsConfig {
  lang?: TargetLang;
  runtime?: TsRuntime;
  faces?: OwnerFacesConfig;
  stages?: OwnerStagesConfig;
}

export interface VibestackStudioConfig {
  dev?: string;
  build?: string;
  check?: string;
}

export interface VibestackSpecConfig {
  dir?: string;
  exclude?: string[];
  owners?: Record<string, string | OwnerTargetConfig>;
}

export interface VibestackConfig {
  mode?: VibestackMode;
  defaults?: VibestackDefaultsConfig;
  spec?: VibestackSpecConfig;
  cacheDir?: string;
  stages?: OwnerStagesConfig;
  drivers?: Record<string, OwnerDriverEntry>;
  explore?: OwnerExploreConfig;
  studio?: VibestackStudioConfig;
  signOff?: boolean;
  remote?: Record<string, unknown>;
}

export interface ResolvedDriverConfig {
  command: string;
  timeoutMs: number;
  cache: boolean;
  keys?: string[];
  probeRaw: boolean;
  cwd: string;
}

export interface ResolvedOwnerConfig {
  area: string;
  dir: string;
  lang: TargetLang;
  targets: TargetLang[];
  runtime: TsRuntime;
  faces: {
    effect: boolean;
    store: boolean;
    react: boolean | "auto";
    uniffi: boolean;
    hypothesis: boolean;
    proptest?: boolean;
  };
  stages: {
    types: Exclude<TypesStageMode, "auto">;
    tests: Exclude<TestsStageMode, "auto">;
    explore: ExploreStageMode;
    verify: VerifyStageMode;
    format?: FormatStageMode;
    audit?: AuditStageMode;
  };
  drivers: Record<string, ResolvedDriverConfig>;
  explore?: OwnerExploreConfig;
  testCommand?: string;
  verifyCommand?: string;
}

export interface ResolvedVibestackConfig {
  mode: VibestackMode;
  defaults: {
    lang: TargetLang;
    runtime: TsRuntime;
  };
  spec: {
    dir: string;
    exclude: string[];
    owners: Record<string, string>;
    ownerConfigs: Record<string, ResolvedOwnerConfig>;
  };
  rootOwner: ResolvedOwnerConfig;
  cacheDir: string;
  stages: {
    types: TypesStageMode;
    tests: TestsStageMode;
    explore: ExploreStageMode;
    verify: VerifyStageMode;
    format?: FormatStageMode;
    audit?: AuditStageMode;
  };
  explore?: OwnerExploreConfig;
  studio: VibestackStudioConfig;
  signOff: boolean;
}

/** The path of a spec under the spec directory as a citation names it, which parse.ts's badSpecName admits: the lint passes a citation only in the shape the citation scanner reads. */
export const CITED_SPEC_PATH = "(?:[A-Za-z0-9]+\\/)*[A-Za-z0-9]+\\.md";

export const OWNER_MANIFEST_FILES = [
  "package.json",
  "Anchor.toml",
  "foundry.toml",
  "Cargo.toml",
  "pyproject.toml",
  "Package.swift",
  "build.gradle.kts",
  "build.gradle",
] as const;

const MODES = new Set<string>(["vibelang", "typescript", "specs-only"]);
const TARGET_LANGS = new Set<string>(["vibelang", "ts", "rust", "python", "solidity", "solana", "swift", "kotlin", "specs-only"]);
const TS_RUNTIMES = new Set<string>(["effect", "plain"]);
const TYPES_MODES = new Set<string>(["auto", "vibelang", "tsc", "cargo", "pyright", "basedpyright", "ty", "mypy", "forge", "anchor", "swift", "kotlin", "gradle", "skip"]);
const TESTS_MODES = new Set<string>(["auto", "vitest", "cargo", "pytest", "forge", "swift", "kotlin", "gradle", "custom", "skip"]);
const EXPLORE_MODES = new Set<string>(["auto", "skip"]);
const VERIFY_MODES = new Set<string>(["none", "kani", "verus", "halmos", "kontrol", "slither", "aderyn", "audit", "crosshair", "custom"]);
const FORMAT_MODES = new Set<string>(["auto", "skip"]);
const AUDIT_MODES = new Set<string>(["auto", "skip"]);

const DEFAULT_DRIVER_TIMEOUT_MS = 10_000;
const MAX_DRIVER_TIMEOUT_MS = 300_000;

const SPEC_AREA = /^[a-z][A-Za-z0-9]*$/;
const OWNER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED_OWNER_ROOTS = new Set([".git", "node_modules", "gen", ".spec-cache", ".cache", ".studio", ".turbo"]);

export function detectOwnerLang(dir: string): TargetLang | undefined {
  if (fs.existsSync(path.join(dir, "Anchor.toml"))) return "solana";
  if (fs.existsSync(path.join(dir, "foundry.toml"))) return "solidity";
  if (fs.existsSync(path.join(dir, "Cargo.toml"))) return "rust";
  if (fs.existsSync(path.join(dir, "pyproject.toml"))) return "python";
  if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "tsconfig.json"))) return undefined;
  if (fs.existsSync(path.join(dir, "Package.swift"))) return "swift";
  if (fs.existsSync(path.join(dir, "build.gradle.kts")) || fs.existsSync(path.join(dir, "build.gradle"))) return "kotlin";
  return undefined;
}

export function defineConfig(config: VibestackConfig): VibestackConfig {
  return config;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRelativeDir(value: unknown, field: string, source: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`${source}: ${field} must be a non-empty relative path`);
  }
  const posix = value.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const segments = posix.split("/");
  if (!posix || posix.startsWith("/") || /^[A-Za-z]:/.test(posix) || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`${source}: ${field} must stay within the project root`);
  }
  return posix;
}

function normalizeDriverCwd(value: unknown, field: string, source: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`${source}: ${field} must be a relative path`);
  }
  const trimmed = value.trim().replaceAll("\\", "/");
  if (trimmed === "." || trimmed === "./") return ".";
  return normalizeRelativeDir(trimmed, field, source);
}

export function validateOwnerDir(value: unknown, field: string, source: string, specDir = "spec"): string {
  if (typeof value === "string") {
    const trimmed = value.trim().replaceAll("\\", "/");
    if (trimmed === "." || trimmed === "./") return "";
  }
  const dir = normalizeRelativeDir(value, field, source);
  const segments = dir.split("/");
  if (segments.some((seg) => !OWNER_SEGMENT.test(seg))) {
    throw new Error(`${source}: ${field} contains an invalid path segment: ${dir}`);
  }
  if (RESERVED_OWNER_ROOTS.has(segments[0]) || dir === specDir || dir.startsWith(`${specDir}/`) || specDir.startsWith(`${dir}/`)) {
    throw new Error(`${source}: ${field} cannot point to reserved directory ${dir}`);
  }
  return dir;
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
  }
}

function parseNonEmptyString(value: unknown, field: string, source: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${source}: ${field} must be a non-empty string`);
  }
  return value.trim();
}

function parseTargetLang(value: unknown, field: string, source: string): TargetLang {
  if (typeof value !== "string" || !TARGET_LANGS.has(value)) {
    throw new Error(`${source}: ${field} must be one of ${[...TARGET_LANGS].join(", ")}`);
  }
  return value as TargetLang;
}

function parseTsRuntime(value: unknown, field: string, source: string): TsRuntime {
  if (typeof value !== "string" || !TS_RUNTIMES.has(value)) {
    throw new Error(`${source}: ${field} must be "effect" or "plain"`);
  }
  return value as TsRuntime;
}

function parseFaces(raw: unknown, field: string, source: string): OwnerFacesConfig {
  if (!isRecord(raw)) throw new Error(`${source}: ${field} must be an object`);
  const faces: OwnerFacesConfig = {};
  for (const key of ["effect", "store", "react", "uniffi", "hypothesis", "proptest"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") throw new Error(`${source}: ${field}.${key} must be true or false`);
      faces[key] = raw[key];
    }
  }
  return faces;
}

function parseExplore(raw: unknown, field: string, source: string): OwnerExploreConfig {
  if (!isRecord(raw)) throw new Error(`${source}: ${field} must be an object`);
  const explore: OwnerExploreConfig = {};
  if (raw.command !== undefined) {
    explore.command = parseNonEmptyString(raw.command, `${field}.command`, source);
  }
  if (raw.url !== undefined) {
    const url = parseNonEmptyString(raw.url, `${field}.url`, source);
    if (!/^https?:\/\/\S+$/.test(url)) {
      throw new Error(`${source}: ${field}.url must be an http:// or https:// URL`);
    }
    explore.url = url;
  }
  if (raw.page !== undefined) {
    const page = parseNonEmptyString(raw.page, `${field}.page`, source);
    if (page.includes("\0") || page.split("/").includes("..")) {
      throw new Error(`${source}: ${field}.page must stay within the owner directory`);
    }
    explore.page = page;
  }
  if (raw.spec !== undefined) {
    explore.spec = normalizeRelativeDir(raw.spec, `${field}.spec`, source);
  }
  if (raw.readyPath !== undefined) {
    const readyPath = parseNonEmptyString(raw.readyPath, `${field}.readyPath`, source);
    if (!readyPath.startsWith("/") || readyPath.includes("\0")) {
      throw new Error(`${source}: ${field}.readyPath must start with "/"`);
    }
    explore.readyPath = readyPath;
  }
  return explore;
}

function parseStages(raw: unknown, field: string, source: string): OwnerStagesConfig {
  if (!isRecord(raw)) throw new Error(`${source}: ${field} must be an object`);
  const stages: OwnerStagesConfig = {};
  if (raw.types !== undefined) {
    if (typeof raw.types !== "string" || !TYPES_MODES.has(raw.types)) {
      throw new Error(`${source}: ${field}.types must be one of ${[...TYPES_MODES].join(", ")}`);
    }
    stages.types = raw.types as TypesStageMode;
  }
  if (raw.tests !== undefined) {
    if (typeof raw.tests !== "string" || !TESTS_MODES.has(raw.tests)) {
      throw new Error(`${source}: ${field}.tests must be one of ${[...TESTS_MODES].join(", ")}`);
    }
    stages.tests = raw.tests as TestsStageMode;
  }
  if (raw.explore !== undefined) {
    if (typeof raw.explore !== "string" || !EXPLORE_MODES.has(raw.explore)) {
      throw new Error(`${source}: ${field}.explore must be one of "auto" or "skip"`);
    }
    stages.explore = raw.explore as ExploreStageMode;
  }
  if (raw.verify !== undefined) {
    if (typeof raw.verify !== "string" || !VERIFY_MODES.has(raw.verify)) {
      throw new Error(`${source}: ${field}.verify must be one of ${[...VERIFY_MODES].join(", ")}`);
    }
    stages.verify = raw.verify as VerifyStageMode;
  }
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !FORMAT_MODES.has(raw.format)) {
      throw new Error(`${source}: ${field}.format must be one of "auto" or "skip"`);
    }
    stages.format = raw.format as FormatStageMode;
  }
  if (raw.audit !== undefined) {
    if (typeof raw.audit !== "string" || !AUDIT_MODES.has(raw.audit)) {
      throw new Error(`${source}: ${field}.audit must be one of "auto" or "skip"`);
    }
    stages.audit = raw.audit as AuditStageMode;
  }
  return stages;
}

function parseDrivers(raw: unknown, field: string, source: string): Record<string, OwnerDriverEntry> {
  if (!isRecord(raw)) throw new Error(`${source}: ${field} must be an object`);
  const drivers: Record<string, OwnerDriverEntry> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const entryField = `${field}.${name}`;
    if (typeof entry === "string") {
      drivers[name] = parseNonEmptyString(entry, entryField, source);
      continue;
    }
    if (!isRecord(entry)) {
      throw new Error(`${source}: ${entryField} must be a command string or driver config object`);
    }
    const cfg: DriverConfig = {
      command: parseNonEmptyString(entry.command, `${entryField}.command`, source),
    };
    if (entry.timeoutMs !== undefined) {
      if (typeof entry.timeoutMs !== "number" || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0 || entry.timeoutMs > MAX_DRIVER_TIMEOUT_MS) {
        throw new Error(`${source}: ${entryField}.timeoutMs must be between 1 and ${MAX_DRIVER_TIMEOUT_MS}`);
      }
      cfg.timeoutMs = entry.timeoutMs;
    }
    if (entry.cache !== undefined) {
      if (typeof entry.cache !== "boolean") throw new Error(`${source}: ${entryField}.cache must be true or false`);
      cfg.cache = entry.cache;
    }
    if (entry.keys !== undefined) {
      if (!Array.isArray(entry.keys) || !entry.keys.length || entry.keys.some((k) => typeof k !== "string" || !k.trim())) {
        throw new Error(`${source}: ${entryField}.keys must be a non-empty array of strings`);
      }
      cfg.keys = entry.keys.map((k) => k.trim());
    }
    if (entry.probeRaw !== undefined) {
      if (typeof entry.probeRaw !== "boolean") throw new Error(`${source}: ${entryField}.probeRaw must be true or false`);
      cfg.probeRaw = entry.probeRaw;
    }
    if (entry.cwd !== undefined) {
      cfg.cwd = normalizeDriverCwd(entry.cwd, `${entryField}.cwd`, source);
    }
    drivers[name] = cfg;
  }
  return drivers;
}

function assertNoOwnerOverlap(entries: readonly { area: string; dir: string; origin: string }[]): void {
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      if (a.dir === b.dir) {
        throw new Error(`${b.origin} assigns ${b.dir || "."} to more than one spec area`);
      }
      if (a.dir && b.dir && (a.dir.startsWith(`${b.dir}/`) || b.dir.startsWith(`${a.dir}/`))) {
        throw new Error(`${b.origin}: overlapping owner directories "${a.dir}" and "${b.dir}"`);
      }
    }
  }
}

function parseOwnersRecord(
  value: unknown,
  field: string,
  source: string,
  specDir: string,
): Record<string, OwnerTargetConfig> {
  if (!isRecord(value)) {
    throw new Error(`${source}: ${field} must map spec areas to workspace directories`);
  }
  const owners: Record<string, OwnerTargetConfig> = {};
  const declared: { area: string; dir: string; origin: string }[] = [];
  for (const [area, entry] of Object.entries(value)) {
    if (!SPEC_AREA.test(area)) {
      throw new Error(`${source}: ${field}.${area} is not a valid spec area name`);
    }
    const entryField = `${field}.${area}`;
    let parsed: OwnerTargetConfig;
    if (typeof entry === "string") {
      parsed = { dir: validateOwnerDir(entry, entryField, source, specDir) };
    } else if (isRecord(entry)) {
      const dir = validateOwnerDir(entry.dir, `${entryField}.dir`, source, specDir);
      parsed = { dir };
      if (entry.lang !== undefined) parsed.lang = parseTargetLang(entry.lang, `${entryField}.lang`, source);
      if (entry.targets !== undefined) {
        if (!Array.isArray(entry.targets) || !entry.targets.length) {
          throw new Error(`${source}: ${entryField}.targets must be a non-empty array of target languages`);
        }
        parsed.targets = entry.targets.map((t, idx) => parseTargetLang(t, `${entryField}.targets[${idx}]`, source));
      }
      if (entry.runtime !== undefined) parsed.runtime = parseTsRuntime(entry.runtime, `${entryField}.runtime`, source);
      if (entry.faces !== undefined) parsed.faces = parseFaces(entry.faces, `${entryField}.faces`, source);
      if (entry.stages !== undefined) parsed.stages = parseStages(entry.stages, `${entryField}.stages`, source);
      if (entry.drivers !== undefined) parsed.drivers = parseDrivers(entry.drivers, `${entryField}.drivers`, source);
      if (entry.explore !== undefined) parsed.explore = parseExplore(entry.explore, `${entryField}.explore`, source);
      if (entry.verify !== undefined) {
        if (typeof entry.verify !== "string" || !VERIFY_MODES.has(entry.verify)) {
          throw new Error(`${source}: ${entryField}.verify must be one of ${[...VERIFY_MODES].join(", ")}`);
        }
        parsed.verify = entry.verify as VerifyStageMode;
      }
      if (entry.testCommand !== undefined) parsed.testCommand = parseNonEmptyString(entry.testCommand, `${entryField}.testCommand`, source);
      if (entry.verifyCommand !== undefined) parsed.verifyCommand = parseNonEmptyString(entry.verifyCommand, `${entryField}.verifyCommand`, source);
    } else {
      throw new Error(`${source}: ${entryField} must be a relative directory string or owner config object`);
    }
    declared.push({ area, dir: parsed.dir, origin: `${source}: ${field}` });
    owners[area] = parsed;
  }
  assertNoOwnerOverlap(declared);
  return owners;
}

function parseRawConfig(raw: unknown, source: string): VibestackConfig {
  if (!isRecord(raw)) throw new Error(`${source}: configuration must be a JSON object`);
  const parsed: VibestackConfig = {};
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !MODES.has(raw.mode)) {
      throw new Error(`${source}: mode must be one of "vibelang", "typescript", or "specs-only"`);
    }
    parsed.mode = raw.mode as VibestackMode;
  }
  if (raw.defaults !== undefined) {
    if (!isRecord(raw.defaults)) throw new Error(`${source}: defaults must be an object`);
    const defaults: VibestackDefaultsConfig = {};
    if (raw.defaults.lang !== undefined) defaults.lang = parseTargetLang(raw.defaults.lang, "defaults.lang", source);
    if (raw.defaults.runtime !== undefined) defaults.runtime = parseTsRuntime(raw.defaults.runtime, "defaults.runtime", source);
    if (raw.defaults.faces !== undefined) defaults.faces = parseFaces(raw.defaults.faces, "defaults.faces", source);
    if (raw.defaults.stages !== undefined) defaults.stages = parseStages(raw.defaults.stages, "defaults.stages", source);
    parsed.defaults = defaults;
  }
  if (raw.cacheDir !== undefined) {
    parsed.cacheDir = normalizeRelativeDir(raw.cacheDir, "cacheDir", source);
  }
  if (raw.spec !== undefined) {
    if (!isRecord(raw.spec)) throw new Error(`${source}: spec must be an object`);
    const spec: VibestackSpecConfig = {};
    if (raw.spec.dir !== undefined) spec.dir = normalizeRelativeDir(raw.spec.dir, "spec.dir", source);
    const specDir = spec.dir ?? "spec";
    if (raw.spec.exclude !== undefined) {
      if (!Array.isArray(raw.spec.exclude) || raw.spec.exclude.some((entry) => typeof entry !== "string")) {
        throw new Error(`${source}: spec.exclude must be an array of relative paths`);
      }
      spec.exclude = raw.spec.exclude.map((entry, index) => normalizeRelativeDir(entry, `spec.exclude[${index}]`, source));
    }
    if (raw.spec.owners !== undefined) {
      spec.owners = parseOwnersRecord(raw.spec.owners, "spec.owners", source, specDir);
    }
    parsed.spec = spec;
  }
  if (raw.signOff !== undefined) {
    if (typeof raw.signOff !== "boolean") throw new Error(`${source}: signOff must be true or false`);
    parsed.signOff = raw.signOff;
  }
  if (raw.stages !== undefined) {
    parsed.stages = parseStages(raw.stages, "stages", source);
  }
  if (raw.drivers !== undefined) {
    parsed.drivers = parseDrivers(raw.drivers, "drivers", source);
  }
  if (raw.explore !== undefined) {
    parsed.explore = parseExplore(raw.explore, "explore", source);
  }
  if (raw.studio !== undefined) {
    if (!isRecord(raw.studio)) throw new Error(`${source}: studio must be an object`);
    const studio: VibestackStudioConfig = {};
    for (const key of ["dev", "build", "check"] as const) {
      if (raw.studio[key] !== undefined) studio[key] = parseNonEmptyString(raw.studio[key], `studio.${key}`, source);
    }
    parsed.studio = studio;
  }
  if (raw.remote !== undefined) {
    if (!isRecord(raw.remote)) throw new Error(`${source}: remote must be an object`);
    parsed.remote = raw.remote;
  }
  return parsed;
}

const EXPLICIT_PROBE_RAW_FALSE = Symbol("explicitProbeRawFalse");

export function isProbeRawExplicitlyDisabled(cfg: ResolvedDriverConfig): boolean {
  return Boolean((cfg as ResolvedDriverConfig & { [EXPLICIT_PROBE_RAW_FALSE]?: boolean })[EXPLICIT_PROBE_RAW_FALSE]);
}

function resolveDrivers(entries: Record<string, OwnerDriverEntry> | undefined): Record<string, ResolvedDriverConfig> {
  if (!entries) return {};
  const resolved: Record<string, ResolvedDriverConfig> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if (typeof entry === "string") {
      resolved[name] = {
        command: entry,
        timeoutMs: DEFAULT_DRIVER_TIMEOUT_MS,
        cache: true,
        probeRaw: false,
        cwd: ".",
      };
    } else {
      const cfg: ResolvedDriverConfig = {
        command: entry.command,
        timeoutMs: entry.timeoutMs ?? DEFAULT_DRIVER_TIMEOUT_MS,
        cache: entry.cache ?? true,
        ...(entry.keys ? { keys: [...entry.keys] } : {}),
        probeRaw: entry.probeRaw ?? false,
        cwd: entry.cwd ?? ".",
      };
      if (entry.probeRaw === false) {
        Object.defineProperty(cfg, EXPLICIT_PROBE_RAW_FALSE, { value: true, enumerable: false });
      }
      resolved[name] = cfg;
    }
  }
  return resolved;
}

function ownerPackage(dir: string): Record<string, unknown> {
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return isRecord(pkg) ? pkg : {};
  } catch {
    return {};
  }
}

function declaresEffect(pkg: Record<string, unknown>): boolean {
  return [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies]
    .some((deps) => isRecord(deps) && Object.hasOwn(deps, "effect"));
}

function pkgUsesVitest(dir: string): boolean {
  const pkg = ownerPackage(dir);
  if (isRecord(pkg.scripts) && typeof pkg.scripts.test === "string" && /\bvitest\b/.test(pkg.scripts.test)) return true;
  if (isRecord(pkg.dependencies) && "vitest" in pkg.dependencies) return true;
  return isRecord(pkg.devDependencies) && "vitest" in pkg.devDependencies;
}

function defaultTypesFor(lang: TargetLang): Exclude<TypesStageMode, "auto"> {
  switch (lang) {
    case "vibelang": return "vibelang";
    case "ts": return "tsc";
    case "rust": return "cargo";
    case "python": return "pyright";
    case "solidity": return "forge";
    case "solana": return "anchor";
    case "swift": return "swift";
    case "kotlin": return "gradle";
    case "specs-only": return "skip";
  }
}

function defaultTestsFor(lang: TargetLang, absDir: string): Exclude<TestsStageMode, "auto"> {
  switch (lang) {
    case "vibelang": return "vitest";
    case "ts": return pkgUsesVitest(absDir) ? "vitest" : "custom";
    case "rust":
    case "solana": return "cargo";
    case "python": return "pytest";
    case "solidity": return "forge";
    case "swift": return "swift";
    case "kotlin": return "gradle";
    case "specs-only": return "skip";
  }
}

function defaultExploreFor(lang: TargetLang, explore?: OwnerExploreConfig): ExploreStageMode {
  if (explore?.command || explore?.url) return "auto";
  return lang === "vibelang" || lang === "ts" ? "auto" : "skip";
}

function resolveOwnerConfig(
  resolvedRoot: string,
  area: string,
  dir: string,
  ownerCfg: Partial<OwnerTargetConfig> | undefined,
  defaultLang: TargetLang,
  defaultRuntime: OwnerRuntimeDefault,
  defaultFaces: OwnerFacesConfig | undefined,
  defaultStages: OwnerStagesConfig | undefined,
  allowDetect: boolean,
): ResolvedOwnerConfig {
  const absDir = dir ? path.join(resolvedRoot, dir) : resolvedRoot;
  const detected = allowDetect && defaultLang !== "specs-only" ? detectOwnerLang(absDir) : undefined;
  const lang: TargetLang = ownerCfg?.lang ?? detected ?? defaultLang;
  const targets = [...new Set<TargetLang>([lang, ...(ownerCfg?.targets ?? [])])];
  const configuredRuntime = ownerCfg?.runtime ?? defaultRuntime;
  const runtime = configuredRuntime !== "legacy-ts" ? configuredRuntime
    : lang === "ts" && ownerCfg?.lang === undefined
      && !(ownerCfg?.faces?.effect ?? defaultFaces?.effect) && !declaresEffect(ownerPackage(absDir))
    ? "plain"
    : "effect";

  const isTsLike = lang === "vibelang" || lang === "ts";
  const defaultEffect = lang === "vibelang" || (lang === "ts" && runtime === "effect");
  const defaultStore = lang === "ts" && runtime === "plain";
  const defaultReact: boolean | "auto" = isTsLike ? "auto" : false;

  const faces = {
    effect: ownerCfg?.faces?.effect ?? defaultFaces?.effect ?? defaultEffect,
    store: ownerCfg?.faces?.store ?? defaultFaces?.store ?? defaultStore,
    react: ownerCfg?.faces?.react ?? defaultFaces?.react ?? defaultReact,
    uniffi: ownerCfg?.faces?.uniffi ?? defaultFaces?.uniffi ?? false,
    hypothesis: ownerCfg?.faces?.hypothesis ?? defaultFaces?.hypothesis ?? targets.includes("python"),
    proptest: ownerCfg?.faces?.proptest ?? defaultFaces?.proptest ?? (targets.includes("rust") || targets.includes("solana")),
  };

  const explore = ownerCfg?.explore;
  const rawTypes = ownerCfg?.stages?.types ?? defaultStages?.types ?? "auto";
  const rawTests = ownerCfg?.stages?.tests ?? defaultStages?.tests ?? "auto";
  const rawExplore = ownerCfg?.stages?.explore ?? defaultStages?.explore;
  const rawVerify = ownerCfg?.stages?.verify ?? ownerCfg?.verify ?? defaultStages?.verify ?? "none";
  const rawFormat = ownerCfg?.stages?.format ?? defaultStages?.format;
  const rawAudit = ownerCfg?.stages?.audit ?? defaultStages?.audit;

  const stages = {
    types: rawTypes === "auto" ? defaultTypesFor(lang) : rawTypes,
    tests: rawTests === "auto" ? defaultTestsFor(lang, absDir) : rawTests,
    explore: rawExplore ?? defaultExploreFor(lang, explore),
    verify: rawVerify,
    ...(rawFormat !== undefined ? { format: rawFormat } : {}),
    ...(rawAudit !== undefined ? { audit: rawAudit } : {}),
  };

  return {
    area,
    dir,
    lang,
    targets,
    runtime,
    faces,
    stages,
    drivers: resolveDrivers(ownerCfg?.drivers),
    ...(explore ? { explore: { ...explore } } : {}),
    ...(ownerCfg?.testCommand ? { testCommand: ownerCfg.testCommand } : {}),
    ...(ownerCfg?.verifyCommand ? { verifyCommand: ownerCfg.verifyCommand } : {}),
  };
}

const CONFIG_CACHE_LIMIT = 64;
const configCache = new Map<string, {
  stamp: string;
  explicitSignOff: boolean;
  ownerStamp: string;
  defaultRuntime: OwnerRuntimeDefault;
  defaultFaces?: OwnerFacesConfig;
  defaultStages?: OwnerStagesConfig;
  config: ResolvedVibestackConfig;
}>();

function statStamp(file: string): string {
  const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : "";
}

function ownerStampsFor(resolvedRoot: string, owners: Record<string, string>): string {
  const dirs = Object.values(owners);
  if (!dirs.length) return "";
  return dirs.sort().map((dir) => {
    const abs = path.join(resolvedRoot, dir);
    return `${dir}=${OWNER_MANIFEST_FILES.map((m) => statStamp(path.join(abs, m))).join(",")}`;
  }).join("|");
}

function readProjectConfig(root: string): { pkgRecord: Record<string, unknown>; rawConfig: VibestackConfig; configSource: string } {
  const configFile = path.join(root, "vibestack.json");
  const packageFile = path.join(root, "package.json");
  const pkg = fs.existsSync(packageFile) ? readJsonFile(packageFile) : undefined;
  const pkgRecord = isRecord(pkg) ? pkg : {};
  if (fs.existsSync(configFile)) return { pkgRecord, rawConfig: parseRawConfig(readJsonFile(configFile), "vibestack.json"), configSource: "vibestack.json" };
  const configSource = "package.json#vibestack";
  return { pkgRecord, rawConfig: pkgRecord.vibestack === undefined ? {} : parseRawConfig(pkgRecord.vibestack, configSource), configSource };
}

function projectStamp(root: string): string {
  return `${statStamp(path.join(root, "vibestack.json"))}|${statStamp(path.join(root, "package.json"))}`;
}

function loadConfigEntry(root: string): { config: ResolvedVibestackConfig; explicitSignOff: boolean } {
  const resolvedRoot = path.resolve(root);
  const stamp = projectStamp(resolvedRoot);
  const cached = configCache.get(resolvedRoot);
  if (cached && cached.stamp === stamp && cached.ownerStamp === ownerStampsFor(resolvedRoot, cached.config.spec.owners)) {
    return cached;
  }

  const { pkgRecord, rawConfig, configSource } = readProjectConfig(resolvedRoot);
  const specDir = rawConfig.spec?.dir ?? "spec";
  const exclude = rawConfig.spec?.exclude ?? [];

  const pkgOwners = pkgRecord.specOwners !== undefined
    ? parseOwnersRecord(pkgRecord.specOwners, "specOwners", "package.json", specDir)
    : {};

  const configOwners: Record<string, OwnerTargetConfig> = {};
  if (rawConfig.spec?.owners) {
    for (const [area, entry] of Object.entries(rawConfig.spec.owners)) {
      configOwners[area] = typeof entry === "string" ? { dir: entry } : entry;
    }
  }

  const mergedOwners: Record<string, OwnerTargetConfig> = { ...pkgOwners, ...configOwners };
  const overlapChecks = Object.entries(mergedOwners).map(([area, entry]) => ({
    area,
    dir: entry.dir,
    origin: Object.hasOwn(configOwners, area) ? `${configSource}: spec.owners` : "package.json: specOwners",
  }));
  assertNoOwnerOverlap(overlapChecks);

  const explicitDefaultLang = rawConfig.defaults?.lang;
  const mode: VibestackMode = rawConfig.mode ?? (
    explicitDefaultLang === undefined || explicitDefaultLang === "vibelang"
      ? "vibelang"
      : explicitDefaultLang === "specs-only"
        ? "specs-only"
        : "typescript"
  );
  const defaultLang: TargetLang = explicitDefaultLang ?? (
    mode === "specs-only" ? "specs-only" : mode === "typescript" ? "ts" : "vibelang"
  );
  const legacyTypeScript = rawConfig.mode === "typescript" && explicitDefaultLang === undefined;
  const defaultRuntime: OwnerRuntimeDefault = rawConfig.defaults?.runtime
    ?? (legacyTypeScript && !declaresEffect(pkgRecord) ? "legacy-ts" : "effect");
  const defaultFaces = rawConfig.defaults?.faces;
  const defaultStages: OwnerStagesConfig = {
    ...(rawConfig.defaults?.stages ?? {}),
    ...(rawConfig.stages ?? {}),
  };

  const explicitRootEntry = Object.entries(mergedOwners).find(([, entry]) => entry.dir === "");
  const rootTarget: Partial<OwnerTargetConfig> = explicitRootEntry
    ? {
        ...explicitRootEntry[1],
        drivers: { ...(rawConfig.drivers ?? {}), ...(explicitRootEntry[1].drivers ?? {}) },
        explore: explicitRootEntry[1].explore ?? rawConfig.explore,
      }
    : {
        drivers: rawConfig.drivers,
        explore: rawConfig.explore,
      };
  const rootOwner = resolveOwnerConfig(
    resolvedRoot,
    explicitRootEntry ? explicitRootEntry[0] : "",
    "",
    rootTarget,
    defaultLang,
    defaultRuntime,
    defaultFaces,
    defaultStages,
    Boolean(explicitRootEntry),
  );

  const owners: Record<string, string> = {};
  const ownerConfigs: Record<string, ResolvedOwnerConfig> = {};
  for (const [area, entry] of Object.entries(mergedOwners)) {
    owners[area] = entry.dir;
    ownerConfigs[area] = entry.dir === ""
      ? rootOwner
      : resolveOwnerConfig(
          resolvedRoot,
          area,
          entry.dir,
          entry,
          defaultLang,
          defaultRuntime,
          defaultFaces,
          defaultStages,
          true,
        );
  }

  const cacheDir = rawConfig.cacheDir ?? ".spec-cache";
  const resolved: ResolvedVibestackConfig = {
    mode,
    defaults: { lang: defaultLang, runtime: defaultRuntime === "legacy-ts" ? "plain" : defaultRuntime },
    spec: { dir: specDir, exclude, owners, ownerConfigs },
    rootOwner,
    cacheDir,
    stages: {
      types: rootOwner.stages.types,
      tests: rootOwner.stages.tests,
      explore: rootOwner.stages.explore,
      verify: rootOwner.stages.verify,
      ...(rootOwner.stages.format !== undefined ? { format: rootOwner.stages.format } : {}),
      ...(rootOwner.stages.audit !== undefined ? { audit: rootOwner.stages.audit } : {}),
    },
    ...(rootOwner.explore ? { explore: rootOwner.explore } : {}),
    studio: { ...(rawConfig.studio ?? {}) },
    signOff: rawConfig.signOff ?? false,
  };
  if (!configCache.has(resolvedRoot) && configCache.size >= CONFIG_CACHE_LIMIT) {
    configCache.delete(configCache.keys().next().value!);
  }
  const entry = {
    stamp,
    explicitSignOff: rawConfig.signOff !== undefined,
    ownerStamp: ownerStampsFor(resolvedRoot, owners),
    defaultRuntime,
    defaultFaces,
    defaultStages,
    config: resolved,
  };
  configCache.set(resolvedRoot, entry);
  return entry;
}

/** Whether the project chose sign-off rather than taking the default. */
export const choosesSignOff = (root: string): boolean => loadConfigEntry(root).explicitSignOff;

export function loadConfig(root: string): ResolvedVibestackConfig {
  return loadConfigEntry(root).config;
}

export function ownerConfigsFor(root: string, dirs: readonly string[]): Map<string, ResolvedOwnerConfig> {
  const resolvedRoot = path.resolve(root);
  const config = loadConfig(resolvedRoot);
  const declared = new Map(Object.values(config.spec.ownerConfigs).map((cfg) => [cfg.dir, cfg]));
  declared.set("", config.rootOwner);
  return new Map(dirs.map((dir) => {
    const normalized = normalizeOwnerPrefix(dir);
    return [dir, declared.get(normalized) ?? conventionalOwner(resolvedRoot, config, normalized)];
  }));
}

function normalizeOwnerPrefix(dirPrefix: string): string {
  const raw = dirPrefix.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return raw === "." ? "" : raw;
}

export function ownerConfigFor(root: string, dirPrefix: string): ResolvedOwnerConfig {
  const resolvedRoot = path.resolve(root);
  const config = loadConfig(resolvedRoot);
  const normalized = normalizeOwnerPrefix(dirPrefix);
  if (!normalized) return config.rootOwner;
  for (const ownerCfg of Object.values(config.spec.ownerConfigs)) {
    if (ownerCfg.dir === normalized) return ownerCfg;
  }
  return conventionalOwner(resolvedRoot, config, normalized);
}

function conventionalOwner(resolvedRoot: string, config: ResolvedVibestackConfig, normalized: string): ResolvedOwnerConfig {
  const cached = configCache.get(resolvedRoot);
  return resolveOwnerConfig(
    resolvedRoot,
    path.posix.basename(normalized),
    normalized,
    undefined,
    config.defaults.lang,
    cached?.defaultRuntime ?? config.defaults.runtime,
    cached?.defaultFaces,
    cached?.defaultStages,
    true,
  );
}

export function isExcludedSpecPath(relPosixPath: string, specConfig: Pick<ResolvedVibestackConfig["spec"], "dir" | "exclude">): boolean {
  if (!specConfig.exclude.length) return false;
  const normalized = relPosixPath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const prefix = `${specConfig.dir}/`;
  const withinSpec = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  for (const excluded of specConfig.exclude) {
    if (normalized === excluded || normalized.startsWith(`${excluded}/`)) return true;
    if (withinSpec === excluded || withinSpec.startsWith(`${excluded}/`)) return true;
    const qualified = `${specConfig.dir}/${excluded}`;
    if (normalized === qualified || normalized.startsWith(`${qualified}/`)) return true;
  }
  return false;
}

export function cacheDirectory(root: string): string {
  const resolved = path.resolve(root);
  const cached = configCache.get(resolved);
  const cfg = cached && cached.stamp === projectStamp(resolved) ? cached.config : loadConfig(resolved);
  return path.join(root, cfg.cacheDir);
}

export interface WorkspaceGlobs {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

function scanYamlUnquoted(text: string, onChar: (ch: string, index: number) => boolean | void): void {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = undefined;
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (onChar(ch, i) === true) {
      return;
    }
  }
}

function stripYamlComment(line: string): string {
  let cut = line.length;
  scanYamlUnquoted(line, (ch, i) => {
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      cut = i;
      return true;
    }
  });
  return line.slice(0, cut);
}

const YAML_ESCAPES: Record<string, string> = {
  "0": "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\x0b", f: "\f", r: "\r",
  e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: "\u00a0", L: "\u2028", P: "\u2029",
};

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (whole, esc: string) => {
        if (esc.startsWith("x") || esc.startsWith("u") || esc.startsWith("U")) {
          return String.fromCodePoint(Number.parseInt(esc.slice(1), 16));
        }
        return YAML_ESCAPES[esc] ?? whole;
      });
    }
  }
  return trimmed;
}

function findFlowClose(flowBuffer: string): number {
  let found = -1;
  scanYamlUnquoted(flowBuffer, (ch, i) => {
    if (i > 0 && ch === "]") {
      found = i;
      return true;
    }
  });
  return found;
}

function splitYamlFlowItems(flowBody: string): string[] {
  const items: string[] = [];
  let start = 0;
  scanYamlUnquoted(flowBody, (ch, i) => {
    if (ch === ",") {
      const piece = unquoteYamlScalar(flowBody.slice(start, i));
      if (piece) items.push(piece);
      start = i + 1;
    }
  });
  const tail = unquoteYamlScalar(flowBody.slice(start));
  if (tail) items.push(tail);
  return items;
}

export function parsePnpmWorkspacePackages(yamlText: string): string[] | undefined {
  const lines = yamlText.split(/\r?\n/);
  const patterns: string[] = [];
  let inPackages = false;
  let inFlow = false;
  let flowBuffer = "";

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (!inPackages) {
      const header = /^packages\s*:(.*)$/.exec(line);
      if (!header) continue;
      inPackages = true;
      const rest = header[1]!.trim();
      if (rest.startsWith("[")) {
        inFlow = true;
        flowBuffer = rest;
        const endIdx = findFlowClose(flowBuffer);
        if (endIdx >= 0) return splitYamlFlowItems(flowBuffer.slice(1, endIdx));
      }
      continue;
    }

    if (inFlow) {
      flowBuffer += ` ${line.trim()}`;
      const endIdx = findFlowClose(flowBuffer);
      if (endIdx >= 0) return splitYamlFlowItems(flowBuffer.slice(1, endIdx));
      continue;
    }

    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inFlow = true;
      flowBuffer = trimmed;
      const endIdx = findFlowClose(flowBuffer);
      if (endIdx >= 0) return splitYamlFlowItems(flowBuffer.slice(1, endIdx));
      continue;
    }
    const itemMatch = /^-\s*(.+)$/.exec(trimmed);
    if (itemMatch) {
      const scalar = unquoteYamlScalar(itemMatch[1]!);
      if (scalar) patterns.push(scalar);
    }
  }

  return inPackages ? patterns : undefined;
}

export function normalizeWorkspacePatterns(rawPatterns: readonly string[]): WorkspaceGlobs {
  const include: string[] = [];
  const exclude: string[] = [];
  const seenInclude = new Set<string>();
  const seenExclude = new Set<string>();

  for (const raw of rawPatterns) {
    let body = raw.trim().replace(/\\/g, "/");
    const negated = body.startsWith("!");
    if (negated) body = body.slice(1).trim();
    while (body.startsWith("./")) body = body.slice(2);
    body = body.replace(/\/+$/, "");
    if (!body || body === ".") continue;
    if (negated) {
      if (!seenExclude.has(body)) {
        seenExclude.add(body);
        exclude.push(body);
      }
    } else if (!seenInclude.has(body)) {
      seenInclude.add(body);
      include.push(body);
    }
  }
  return { include, exclude };
}

export function workspaceGlobs(root: string): WorkspaceGlobs {
  const yamlPath = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(yamlPath)) {
    const parsed = parsePnpmWorkspacePackages(fs.readFileSync(yamlPath, "utf8"));
    if (parsed !== undefined) return normalizeWorkspacePatterns(parsed);
  }
  const rootPkgPath = path.join(root, "package.json");
  if (fs.existsSync(rootPkgPath)) {
    try {
      const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8")) as { workspaces?: unknown };
      const raw = Array.isArray(rootPkg.workspaces)
        ? rootPkg.workspaces
        : rootPkg.workspaces && typeof rootPkg.workspaces === "object" && Array.isArray((rootPkg.workspaces as { packages?: unknown }).packages)
          ? (rootPkg.workspaces as { packages: unknown[] }).packages
          : [];
      return normalizeWorkspacePatterns(raw.filter((item): item is string => typeof item === "string"));
    } catch {
      return { include: [], exclude: [] };
    }
  }
  return { include: [], exclude: [] };
}

const WORKSPACE_SCAN_EXCLUDES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/gen/**",
  "**/.spec-cache/**",
  "**/.cache/**",
  "**/.turbo/**",
  "**/.worktrees/**",
  "**/test/fixtures/**",
];

export function workspaceMemberDirs(root: string): string[] {
  const globs = workspaceGlobs(root);
  if (globs.include.length === 0) {
    return ["apps", "packages"].flatMap((container) => {
      const containerDir = path.join(root, container);
      if (!fs.existsSync(containerDir)) return [];
      return fs.readdirSync(containerDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(containerDir, entry.name, "package.json")))
        .map((entry) => `${container}/${entry.name}`)
        .sort((a, b) => a.localeCompare(b));
    });
  }
  const manifestPatterns = globs.include.map((pat) => `${pat}/package.json`);
  const excludePatterns = [
    ...WORKSPACE_SCAN_EXCLUDES,
    "package.json",
    ...globs.exclude.flatMap((pat) => [`${pat}/package.json`, `${pat}/**/package.json`]),
  ];
  const found = fs.globSync(manifestPatterns, { cwd: root, exclude: excludePatterns })
    .map((rel) => rel.split(path.sep).join("/"))
    .filter((rel) => rel.endsWith("/package.json"))
    .map((rel) => rel.slice(0, -"/package.json".length))
    .filter((dirRel) => !globs.exclude.some((pat) => path.matchesGlob(dirRel, pat)));
  return [...new Set(found)].sort((a, b) => a.localeCompare(b));
}

function tomlArrayStrings(buf: string): string[] | undefined {
  const out: string[] = [];
  let i = buf.indexOf("[");
  if (i < 0) return undefined;
  i += 1;
  while (i < buf.length) {
    const ch = buf[i]!;
    if (ch === "]") return out;
    if (ch === "#") {
      const eol = buf.indexOf("\n", i);
      if (eol < 0) return undefined;
      i = eol + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let value = "";
      i += 1;
      let closed = false;
      while (i < buf.length) {
        const c = buf[i]!;
        if (c === ch) {
          closed = true;
          i += 1;
          break;
        }
        if (ch === '"' && c === "\\" && i + 1 < buf.length) {
          const esc = buf[i + 1]!;
          const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
          if (esc === "u" || esc === "U") {
            const width = esc === "u" ? 4 : 8;
            const hex = buf.slice(i + 2, i + 2 + width);
            if (new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) {
              value += String.fromCodePoint(Number.parseInt(hex, 16));
              i += 2 + width;
              continue;
            }
          }
          value += simple[esc] ?? esc;
          i += 2;
          continue;
        }
        value += c;
        i += 1;
      }
      if (!closed) return undefined;
      if (value) out.push(value);
      continue;
    }
    i += 1;
  }
  return undefined;
}

function parseTomlSectionStringArray(text: string, sectionRe: RegExp, key: string): string[] {
  const lines = text.split(/\r?\n/);
  let inSection = false;
  let collecting = false;
  let buf = "";
  const keyRe = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`);
  for (const rawLine of lines) {
    if (!collecting) {
      const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(rawLine);
      if (header) {
        inSection = sectionRe.test(`[${header[1]!.trim()}]`);
        continue;
      }
      if (!inSection) continue;
      const m = keyRe.exec(rawLine);
      if (!m) continue;
      buf = m[1]!;
      collecting = true;
    } else {
      buf += `\n${rawLine}`;
    }
    const parsed = tomlArrayStrings(buf);
    if (parsed !== undefined) return parsed;
  }
  return [];
}

export function expandWorkspacePattern(root: string, pattern: string): string[] {
  const norm = pattern.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!norm) return [];
  if (norm === ".") return ["."];
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return [];
  const parts = norm.split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) return [];
  const rootAbs = path.resolve(root);
  const withinRoot = (candidateAbs: string): boolean => {
    const rel = path.relative(rootAbs, candidateAbs);
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  let frontier = [""];
  for (const part of parts) {
    const next: string[] = [];
    const hasWild = part.includes("*");
    const re = hasWild ? new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`) : undefined;
    for (const rel of frontier) {
      const base = rel ? path.resolve(rootAbs, rel) : rootAbs;
      if (!withinRoot(base)) continue;
      if (!hasWild) {
        const candidate = rel ? `${rel}/${part}` : part;
        const candAbs = path.resolve(rootAbs, candidate);
        if (withinRoot(candAbs) && fs.statSync(candAbs, { throwIfNoEntry: false })?.isDirectory()) next.push(candidate);
      } else {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "target" || !re!.test(entry.name)) continue;
          const candidate = rel ? `${rel}/${entry.name}` : entry.name;
          const candAbs = path.resolve(rootAbs, candidate);
          if (withinRoot(candAbs)) next.push(candidate);
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return frontier;
}

export function cargoWorkspaceMemberDirs(dir: string): Set<string> {
  const manifestPath = path.join(dir, "Cargo.toml");
  if (!fs.existsSync(manifestPath)) return new Set();
  let text: string;
  try { text = fs.readFileSync(manifestPath, "utf8"); } catch { return new Set(); }
  const memberPatterns = parseTomlSectionStringArray(text, /^\[workspace\]$/i, "members");
  if (!memberPatterns.length) return new Set();
  const excludePatterns = parseTomlSectionStringArray(text, /^\[workspace\]$/i, "exclude");
  const excluded = new Set<string>(["gen"]);
  for (const pat of excludePatterns) {
    for (const hit of expandWorkspacePattern(dir, pat)) excluded.add(hit);
  }
  const members = new Set<string>();
  for (const pat of memberPatterns) {
    for (const hit of expandWorkspacePattern(dir, pat)) {
      if (!excluded.has(hit)) members.add(hit);
    }
  }
  return members;
}
