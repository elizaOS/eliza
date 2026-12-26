import { pendingNotes } from "./prototype-notes.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  cacheDirectory,
  cargoWorkspaceMemberDirs,
  detectOwnerLang,
  isExcludedSpecPath,
  loadConfig,
  OWNER_MANIFEST_FILES,
  ownerConfigFor,
  workspaceMemberDirs,
  type ResolvedOwnerConfig,
  type ResolvedVibestackConfig,
  type TargetLang,
} from "./config.ts";
import { findBin, findDafny, formatStamp, onPath, tryLock, writeWhole } from "./run.ts";
import { IN_REPO_WORKTREES, TOOL_IGNORE_DIRS } from "./skill-links.ts";
import { collectTargetFastStamps, pageEnvironment, POLYGLOT_TARGET_MANIFESTS, sameEntries, targetEnvironment } from "./targets/stamps.ts";

export { sameEntries };

const JS_ROOT_FILES = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "tsconfig.json", "package.json"] as const;
const ROOT_FILES_BY_LANG: Readonly<Record<TargetLang, readonly string[]>> = {
  vibelang: JS_ROOT_FILES,
  ts: JS_ROOT_FILES,
  "specs-only": JS_ROOT_FILES,
  rust: ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rust-toolchain"],
  python: ["pyproject.toml", "uv.lock", ".python-version"],
  solidity: ["foundry.toml", "remappings.txt", ".gitmodules"],
  solana: ["Anchor.toml", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "codama.json"],
  swift: ["Package.swift", "Package.resolved"],
  kotlin: ["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts", "gradle.lockfile"],
};
const NON_TS_PAGE_CANDIDATES = ["static/index.html", "templates/index.html", "web/index.html", "public/index.html"] as const;

const ext = path.extname(import.meta.filename);
const TOOL_DIRS = ["", "gen", "testing", "stories", "design", "targets", "qa", "emulate", "proof"] as const;
const POLYGLOT_TOOL_FILES: Readonly<Record<string, readonly TargetLang[]>> = {
  [`gen/rust${ext}`]: ["rust", "solana"],
  [`gen/python${ext}`]: ["python"],
  [`gen/solidity${ext}`]: ["solidity"],
  [`gen/solana${ext}`]: ["solana"],
  [`targets/rust${ext}`]: ["rust", "solana"],
  [`targets/rust-inputs${ext}`]: ["rust", "solana"],
  [`targets/python${ext}`]: ["python"],
  [`targets/solidity${ext}`]: ["solidity"],
  [`targets/solana${ext}`]: ["solana"],
  [`targets/solana-idl${ext}`]: ["solana"],
  [`targets/swift${ext}`]: ["swift"],
  [`targets/kotlin${ext}`]: ["kotlin"],
  [`lint-polyglot${ext}`]: ["rust", "python", "solidity", "solana", "swift", "kotlin"],
};
const SKIP_DIRS = new Set<string>([
  ...TOOL_IGNORE_DIRS.filter((dir) => dir !== "gen"),
  ...Object.values(IN_REPO_WORKTREES).map((dir) => dir.split("/")[0]),
  "node_modules", "build", "out", "coverage", "storybook-static",
  "__traces__", "__screenshots__", ".git", ".cursor", ".agents", ".codex", ".DS_Store",
  ".next", ".shared",
  "target", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  "broadcast", ".anchor", "test-ledger", ".build", ".gradle", "DerivedData",
]);
const CHECK_ENV_KEYS = [
  "NODE_PATH", "NODE_OPTIONS", "NODE_PRESERVE_SYMLINKS", "NODE_PRESERVE_SYMLINKS_MAIN",
  "PATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "QUINT_HOME", "XDG_CACHE_HOME", "VIBESTACK_CACHE", "VIBESTACK_FORMAL_CACHE",
  "CHROME", "PLAYWRIGHT_BROWSERS_PATH", "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE", "CI", "SPEC_TESTS", "DAFNY", "Z3", "NODE_ENV", "TZ",
] as const;

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sha = (...parts: string[]) => digest(JSON.stringify(parts));

export const GEN_MANIFEST_VERSION = 3;
export const CHECK_MANIFEST_VERSION = 3;

export interface GenManifestOutput {
  dir: string;
  entries: [string, string][] | null;
}

interface GenManifest {
  version: typeof GEN_MANIFEST_VERSION;
  key: string;
  outputs: GenManifestOutput[];
}

export interface Result {
  ok: boolean;
  stage: "model" | "always" | "sometimes" | "replay" | "types" | "proof" | "tests" | "traces" | "explore" | "prototype" | "review" | "skipped";
  summary: string;
  detail: string;
  where?: string;
  /** The rules the result concerns, each by its spec and key. */
  rules?: { file: string; key: string }[];
}

export interface CheckManifest {
  version: typeof CHECK_MANIFEST_VERSION;
  root: string;
  toolDir: string;
  envKey: string;
  includeExplore: boolean;
  toolStamps: [string, string][];
  toolchainStamps: [string, string][];
  watchedTrees: [string, boolean, [string, string][] | null][];
  extraFiles: [string, string][];
  results: Result[];
  next: string;
}

function rootFilesForLangs(langs: ReadonlySet<TargetLang>): string[] {
  const files = new Set<string>();
  for (const lang of langs) {
    for (const name of ROOT_FILES_BY_LANG[lang]) files.add(name);
  }
  return [...files];
}

function statInfo(file: string, follow = true): { stamp: string; ctimeMs: number; isFile: boolean; isDir: boolean; isLink: boolean } | undefined {
  const s = follow
    ? fs.statSync(file, { bigint: true, throwIfNoEntry: false })
    : fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!s) return undefined;
  return {
    stamp: formatStamp(s),
    ctimeMs: Number(s.ctimeNs) / 1e6,
    isFile: s.isFile(),
    isDir: s.isDirectory(),
    isLink: s.isSymbolicLink(),
  };
}

function stampOf(file: string, follow = true, clock?: { maxCtimeMs: number }): string {
  const info = statInfo(file, follow);
  if (!info) return "";
  if (clock && info.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = info.ctimeMs;
  if (info.isLink) {
    try { return `l:${info.stamp}:${fs.readlinkSync(file)}`; } catch { return `l:${info.stamp}`; }
  }
  return `${info.isFile ? "f" : info.isDir ? "d" : "o"}:${info.stamp}`;
}

function stampEntrySafe(file: string, clock?: { maxCtimeMs: number }): string | undefined {
  const info = statInfo(file, false);
  if (!info) return "";
  if (clock && info.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = info.ctimeMs;
  if (info.isLink) {
    const target = statInfo(file, true);
    if (!target?.isFile) return undefined;
    if (clock && target.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = target.ctimeMs;
    try {
      return `l:${info.stamp}:${fs.readlinkSync(file)}->${fs.realpathSync(file)}:${target.stamp}`;
    } catch {
      return undefined;
    }
  }
  return `${info.isFile ? "f" : info.isDir ? "d" : "o"}:${info.stamp}`;
}

// eslint-disable-next-line no-control-regex
export function fastManifestText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function fastManifestSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const fastManifestValueIdFields = new Set(["lang", "stage", "type", "kind", "source"])
const fastManifestValueSourceFields = new Set([])
export function fastManifestValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (fastManifestValueIdFields.has(field)) return fastManifestText(value)
    if (fastManifestValueSourceFields.has(field)) return fastManifestSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(fastManifestValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = fastManifestText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (fastManifestValueIdFields.has(field) || fastManifestValueSourceFields.has(field)) ? field : clean
      const cleaned = fastManifestValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function fastManifestName(value: unknown): string {
  return typeof value === "string" ? fastManifestText(value) : ""
}

export function snapshotGenDir(dir: string, skipRootExtras: boolean, clock?: { maxCtimeMs: number }): [string, string][] | null {
  const info = statInfo(dir, false);
  if (!info?.isDir) return null;
  if (clock && info.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = info.ctimeMs;
  const names = fs.readdirSync(dir).filter((name) => !skipRootExtras || (name !== "traces" && name !== "proof")).sort();
  return names.map((name): [string, string] => [name, stampOf(path.join(dir, name), false, clock)]);
}

export function sameManifestOutputs(a: GenManifestOutput[], b: GenManifestOutput[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].dir !== b[i].dir) return false;
    const ae = a[i].entries;
    const be = b[i].entries;
    if (ae === null || be === null) { if (ae !== be) return false; continue; }
    if (!sameEntries(ae, be)) return false;
  }
  return true;
}

function manifestFilesFor(ownerCfg?: ResolvedOwnerConfig, activeLangs?: ReadonlySet<TargetLang>): readonly string[] {
  const langs: Iterable<TargetLang> | undefined = ownerCfg?.targets ?? activeLangs;
  if (!langs) return OWNER_MANIFEST_FILES;
  const files = new Set<string>();
  for (const lang of langs) {
    const manifests = POLYGLOT_TARGET_MANIFESTS[fastManifestText(lang) as TargetLang];
    if (manifests) {
      for (const name of manifests) files.add(name);
    } else if (fastManifestText(lang) === "vibelang" || fastManifestText(lang) === "ts") {
      files.add("package.json");
    }
  }
  return files.size > 0 ? [...files].sort() : OWNER_MANIFEST_FILES;
}

function ownerConfigByDir(specConfig: ResolvedVibestackConfig["spec"]): Map<string, ResolvedOwnerConfig> {
  const byDir = new Map<string, ResolvedOwnerConfig>();
  for (const ownerCfg of Object.values(specConfig.ownerConfigs)) {
    byDir.set(ownerCfg.dir, ownerCfg);
  }
  return byDir;
}

function containerDirsOf(root: string, specConfig: ResolvedVibestackConfig["spec"]): string[] {
  const containers = new Set<string>();
  for (const dir of Object.values(specConfig.owners)) {
    const slash = dir.indexOf("/");
    if (slash > 0) containers.add(dir.slice(0, slash));
  }
  for (const conventional of ["apps", "packages"]) {
    if (fs.existsSync(path.join(root, conventional))) containers.add(conventional);
  }
  return [...containers].sort();
}

function hasAnyOwnerManifest(absDir: string, manifests: readonly string[] = OWNER_MANIFEST_FILES): boolean {
  return manifests.some((file) => fs.existsSync(path.join(absDir, file)));
}

function isUnownedConventionalDir(root: string, dir: string, specDir: string): boolean {
  const full = path.join(root, dir);
  return Boolean(fs.statSync(full, { throwIfNoEntry: false })?.isDirectory())
    && hasAnyOwnerManifest(full)
    && !fs.existsSync(path.join(full, specDir));
}

function fastCodeDirs(root: string, specConfig: ResolvedVibestackConfig["spec"]): string[] {
  const specRoot = path.join(root, specConfig.dir);
  const claimed = new Set(Object.values(specConfig.owners).filter(Boolean));
  const owners = new Set<string>();
  if (fs.existsSync(specRoot)) {
    for (const name of fs.readdirSync(specRoot)) {
      if (isExcludedSpecPath(`${specConfig.dir}/${name}`, specConfig)) continue;
      const isDeclared = Object.hasOwn(specConfig.owners, name);
      if (isDeclared) {
        const declared = specConfig.owners[name];
        if (!declared) continue;
        const full = path.join(root, declared);
        if (fs.statSync(full, { throwIfNoEntry: false })?.isDirectory() && !fs.existsSync(path.join(full, specConfig.dir))) {
          owners.add(`${declared}/`);
        }
        continue;
      }
      const candidates = [`apps/${name}`, `packages/${name}`].filter((dir) => !claimed.has(dir));
      const found = candidates.find((dir) => isUnownedConventionalDir(root, dir, specConfig.dir));
      if (found) owners.add(`${found}/`);
    }
  }
  for (const cfg of Object.values(specConfig.ownerConfigs)) {
    if (!cfg.dir) continue;
    const full = path.join(root, cfg.dir);
    if (fs.statSync(full, { throwIfNoEntry: false })?.isDirectory() && !fs.existsSync(path.join(full, specConfig.dir))) {
      owners.add(`${cfg.dir}/`);
    }
  }
  return ["", ...[...owners].sort()];
}

function toolDirStamps(includeLib: boolean, activeLangs: ReadonlySet<TargetLang>, clock?: { maxCtimeMs: number }): [string, string][] {
  const entries: [string, string][] = [];
  for (const dir of TOOL_DIRS) {
    const full = path.join(import.meta.dirname, dir);
    const dirStamp = stampOf(full, true, clock);
    if (!dirStamp) continue;
    entries.push([`dir:${dir}`, dirStamp]);
    for (const name of fs.readdirSync(full).sort()) {
      if (!name.endsWith(ext)) continue;
      const rel = dir ? `${dir}/${name}` : name;
      if (rel === `selftest${ext}` || rel === `remote-cache${ext}`) continue;
      const requiredLangs = POLYGLOT_TOOL_FILES[rel];
      if (requiredLangs && !requiredLangs.some((lang) => activeLangs.has(lang))) continue;
      entries.push([rel, stampOf(path.join(full, name), true, clock)]);
    }
  }
  const stdDir = path.join(import.meta.dirname, "std");
  if (fs.existsSync(stdDir)) {
    entries.push(["dir:std", stampOf(stdDir, true, clock)]);
    for (const name of fs.readdirSync(stdDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md") || (includeLib && f.endsWith(".proof.dfy"))).sort()) {
      entries.push([`std/${name}`, stampOf(path.join(stdDir, name), true, clock)]);
    }
  }
  if (includeLib) {
    const lib = path.join(import.meta.dirname, "proof", "lib.dfy");
    entries.push(["proof/lib.dfy", stampOf(lib, true, clock)]);
  }
  return entries;
}

function findPackageDir(realExe: string, pkgName: string, scopeDir?: string): { dir: string; pkg?: Record<string, unknown> } | undefined {
  const binDir = path.dirname(realExe);
  const direct = scopeDir
    ? path.resolve(binDir, "..", scopeDir, pkgName.split("/")[1], "package.json")
    : path.resolve(binDir, "..", pkgName, "package.json");
  if (fs.existsSync(direct)) {
    try {
      const dir = fs.realpathSync(path.dirname(direct));
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
      return { dir, pkg };
    } catch { /* fall through */ }
  }
  for (let dir = binDir; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const candidate = path.join(dir, "package.json");
    if (!fs.existsSync(candidate)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as Record<string, unknown>;
      if (pkg.name === pkgName) return { dir, pkg };
    } catch { /* ignore */ }
  }
  return undefined;
}

export function quintFastStamps(root: string, clock?: { maxCtimeMs: number }): string[] | undefined {
  const exe = findBin("quint", root);
  if (!exe) return undefined;
  const exeStamp = stampOf(exe, false, clock);
  if (!exeStamp) return undefined;
  let realExe: string;
  try { realExe = fs.realpathSync(exe); } catch { return undefined; }
  const realStamp = stampOf(realExe, true, clock);
  if (!realStamp) return undefined;
  const stamps = [
    exe, exeStamp, realExe, realStamp,
    process.execPath, process.version, process.platform, process.arch,
    process.env.NODE_PATH ?? "", process.env.NODE_OPTIONS ?? "",
    process.env.NODE_PRESERVE_SYMLINKS ?? "", process.env.NODE_PRESERVE_SYMLINKS_MAIN ?? "",
  ];
  const found = findPackageDir(realExe, "@informalsystems/quint", "@informalsystems");
  if (found) {
    const manifestPath = path.join(found.dir, "package.json");
    stamps.push(manifestPath, stampOf(manifestPath, true, clock));
    const binField = found.pkg?.bin as string | Record<string, string> | undefined;
    const binEntry = typeof binField === "string" ? binField : binField?.quint;
    if (typeof binEntry === "string") {
      const entry = path.resolve(found.dir, binEntry);
      stamps.push(entry, stampOf(entry, true, clock));
    }
    const cliCommands = path.join(found.dir, "dist", "src", "cliCommands.js");
    stamps.push(cliCommands, stampOf(cliCommands, true, clock));
    const binaryManager = path.join(found.dir, "dist", "src", "rust", "binaryManager.js");
    stamps.push(binaryManager, stampOf(binaryManager, true, clock));
  }
  for (let dir = path.dirname(exe); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const modYaml = path.basename(dir) === "node_modules" ? path.join(dir, ".modules.yaml") : path.join(dir, "node_modules", ".modules.yaml");
    if (fs.existsSync(modYaml)) { stamps.push(modYaml, stampOf(modYaml, true, clock)); break; }
  }
  for (let dir = path.resolve(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const lock = path.join(dir, "pnpm-lock.yaml");
    if (fs.existsSync(lock)) { stamps.push(lock, stampOf(lock, true, clock)); break; }
  }
  return stamps;
}

function lscFastStamps(root: string, clock?: { maxCtimeMs: number }): [string, string][] | undefined {
  const exe = findBin("lsc", root);
  if (!exe) return [["lsc", ""]];
  const entries: [string, string][] = [["lsc:exe", `${exe}|${stampOf(exe, false, clock)}`]];
  try {
    const realExe = fs.realpathSync(exe);
    entries.push(["lsc:real", `${realExe}|${stampOf(realExe, true, clock)}`]);
    const found = findPackageDir(realExe, "lemmascript");
    if (!found) return undefined;
    const pkgPath = path.join(found.dir, "package.json");
    entries.push(["lsc:pkg", stampOf(pkgPath, true, clock)]);
    const distDir = path.join(found.dir, "tools", "dist");
    entries.push(["lsc:dist-dir", stampOf(distDir, true, clock)]);
    for (const name of fs.readdirSync(distDir).filter((f) => f.endsWith(".js")).sort()) {
      entries.push([`lsc:dist/${name}`, stampOf(path.join(distDir, name), true, clock)]);
    }
  } catch {
    return undefined;
  }
  return entries;
}

function findPlaywrightCoreDir(root: string): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const pwPkg = req.resolve("playwright/package.json");
    return path.dirname(createRequire(pwPkg).resolve("playwright-core"));
  } catch { /* fall through */ }
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", "playwright-core");
    if (fs.existsSync(path.join(candidate, "browsers.json"))) return candidate;
    if (dir === path.dirname(dir)) return undefined;
  }
}

function chromiumFastStamps(root: string, clock?: { maxCtimeMs: number }): [string, string][] {
  const entries: [string, string][] = [];
  const chrome = process.env.CHROME;
  if (chrome) entries.push(["chrome:env", `${chrome}|${stampOf(chrome, true, clock)}`]);
  const pwCoreDir = findPlaywrightCoreDir(root);
  if (pwCoreDir) {
    const browsers = path.join(pwCoreDir, "browsers.json");
    entries.push(["pw:browsers.json", `${browsers}|${stampOf(browsers, true, clock)}`]);
  }
  const envBrowsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const cacheBase = envBrowsers === "0"
    ? (pwCoreDir ? path.join(pwCoreDir, ".local-browsers") : "")
    : envBrowsers
      ? path.resolve(envBrowsers)
      : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Caches", "ms-playwright")
        : process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
        : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ms-playwright");
  entries.push(["pw:cache", `${cacheBase}|${cacheBase ? stampOf(cacheBase, true, clock) : ""}`]);
  if (cacheBase && fs.existsSync(cacheBase)) {
    try {
      for (const name of fs.readdirSync(cacheBase).filter((n) => n.startsWith("chromium")).sort()) {
        entries.push([`pw:${name}`, stampOf(path.join(cacheBase, name), true, clock)]);
      }
    } catch { /* ignore */ }
  }
  return entries;
}

function wrapperDotnet(file: string): string | undefined {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 8192) return undefined;
    const text = fs.readFileSync(file, "utf8");
    const match = text.match(/(?:^|[\s"'=])((?:\/|[A-Za-z]:[\\/])[^\s"'`]*?dotnet(?:\.exe)?)(?=[\s"'`]|$)/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function dafnyFastStamps(_root: string, clock?: { maxCtimeMs: number }): [string, string][] {
  const exe = findDafny();
  if (!exe) return [["dafny", ""]];
  const entries: [string, string][] = [["dafny:exe", `${exe}|${stampOf(exe, false, clock)}`]];
  try {
    const realExe = fs.realpathSync(exe);
    entries.push(["dafny:real", `${realExe}|${stampOf(realExe, true, clock)}`]);
    const dir = path.dirname(realExe);
    const dll = path.join(dir, "Dafny.dll");
    const hasDll = fs.existsSync(dll);
    if (hasDll) entries.push(["dafny:dll", stampOf(dll, true, clock)]);
    const libexecDll = path.resolve(dir, "..", "libexec", "Dafny.dll");
    const hasLibexec = fs.existsSync(libexecDll);
    if (hasLibexec) entries.push(["dafny:libexec", stampOf(libexecDll, true, clock)]);
    const dotnet = wrapperDotnet(exe) ?? wrapperDotnet(realExe) ?? ((hasDll || hasLibexec) ? onPath("dotnet") : undefined);
    if (dotnet) entries.push(["dafny:dotnet", `${dotnet}|${stampOf(dotnet, true, clock)}`]);
    const preferredZ3 = (name: string) => name.includes("4.12.1") ? 0 : name.includes("4.8.5") ? 1 : 2;
    const bundledZ3 = [dir, path.resolve(dir, "..", "libexec")]
      .map((d) => path.join(d, "z3", "bin"))
      .filter((d) => fs.existsSync(d))
      .flatMap((d) => fs.readdirSync(d).filter((name) => /^z3(-\d+(\.\d+)*)?(\.exe)?$/.test(name))
        .sort((a, b) => preferredZ3(a) - preferredZ3(b) || a.localeCompare(b))
        .map((name) => path.join(d, name)));
    const besideZ3 = path.join(path.dirname(exe), process.platform === "win32" ? "z3.exe" : "z3");
    const besideOk = (() => {
      if (!fs.statSync(besideZ3, { throwIfNoEntry: false })?.isFile()) return false;
      if (process.platform === "win32") return true;
      try { fs.accessSync(besideZ3, fs.constants.X_OK); return true; } catch { return false; }
    })();
    const z3 = [...bundledZ3, ...(besideOk ? [besideZ3] : []), ...(onPath("z3") ? [onPath("z3")!] : [])].find((p) => fs.existsSync(p));
    if (z3) entries.push(["dafny:z3", `${z3}|${stampOf(z3, true, clock)}`]);
  } catch {
    entries.push(["dafny:real", ""]);
  }
  return entries;
}

function evaluatorFastStamps(clock?: { maxCtimeMs: number }): [string, string][] {
  const home = process.env.QUINT_HOME ?? path.join(os.homedir(), ".quint");
  if (!path.isAbsolute(home)) return [["quint-home", home]];
  const homeStamp = stampOf(home, false, clock);
  if (!homeStamp) return [["quint-home", ""]];
  const entries: [string, string][] = [["quint-home", `${home}|${homeStamp}`]];
  try {
    const binary = process.platform === "win32" ? "quint_evaluator.exe" : "quint_evaluator";
    for (const name of fs.readdirSync(home).filter((n) => n.startsWith("rust-evaluator-")).sort()) {
      entries.push([`quint-eval:${name}`, stampOf(path.join(home, name, binary), true, clock)]);
    }
  } catch { /* ignore */ }
  return entries;
}

function binFastStamp(name: string, root: string, clock?: { maxCtimeMs: number }): [string, string] {
  const exe = findBin(name, root);
  if (!exe) return [`bin:${name}`, ""];
  let real = "";
  try { real = fs.realpathSync(exe); } catch { /* ignore */ }
  return [`bin:${name}`, `${exe}|${stampOf(exe, false, clock)}|${real}|${real ? stampOf(real, true, clock) : ""}`];
}

function specFileStamps(root: string, specConfig: ResolvedVibestackConfig["spec"], clock?: { maxCtimeMs: number }): [string, string][] | undefined {
  const dir = path.join(root, specConfig.dir);
  const rootInfo = statInfo(dir, false);
  if (!rootInfo || rootInfo.isLink || !rootInfo.isDir) return undefined;
  if (clock && rootInfo.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = rootInfo.ctimeMs;
  const entries: [string, string][] = [];
  const stack: string[] = [dir];
  while (stack.length) {
    const folder = stack.pop()!;
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, item.name);
      const rel = path.relative(root, full).replaceAll(path.sep, "/");
      if (isExcludedSpecPath(rel, specConfig)) continue;
      if (item.isSymbolicLink()) return undefined;
      if (item.isDirectory()) stack.push(full);
      else if (item.isFile() && item.name.endsWith(".md")) entries.push([rel, stampOf(full, false, clock)]);
    }
  }
  if (!entries.length) return undefined;
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return entries;
}

function containerStamps(
  root: string,
  specConfig: ResolvedVibestackConfig["spec"],
  activeLangs: ReadonlySet<TargetLang>,
  clock?: { maxCtimeMs: number },
): [string, string][] {
  const out: [string, string][] = [];
  const byDir = ownerConfigByDir(specConfig);
  const candidates = new Set<string>(Object.values(specConfig.owners).filter(Boolean));
  for (const container of containerDirsOf(root, specConfig)) {
    const dir = path.join(root, container);
    if (!fs.existsSync(dir)) { out.push([container, ""]); continue; }
    out.push([container, stampOf(dir, false, clock)]);
    try {
      for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!item.isDirectory() || SKIP_DIRS.has(item.name)) continue;
        candidates.add(`${container}/${item.name}`);
      }
    } catch { /* ignore */ }
  }
  for (const rel of [...candidates].sort()) {
    const manifests = manifestFilesFor(byDir.get(rel), activeLangs);
    for (const file of manifests) {
      out.push([`${rel}/${file}`, stampOf(path.join(root, rel, file), true, clock)]);
    }
    out.push([`${rel}/${specConfig.dir}`, stampOf(path.join(root, rel, specConfig.dir), false, clock)]);
  }
  return out;
}

export function genManifestInputs(root: string): { key: string; dirs: string[]; maxCtimeMs: number } | undefined {
  const clock = { maxCtimeMs: 0 };
  const quintStamps = quintFastStamps(root, clock);
  if (!quintStamps) return undefined;
  const config = loadConfig(root);
  const specStamps = specFileStamps(root, config.spec, clock);
  if (!specStamps) return undefined;
  const dirs = fastCodeDirs(root, config.spec);
  const { langs } = activeTargetOwners(root, config, dirs);
  const byDir = ownerConfigByDir(config.spec);
  const ownerStamps: [string, string][] = [];
  for (const dir of dirs) {
    const cleanDir = dir.replace(/\/+$/, "");
    const ownerCfg = cleanDir ? byDir.get(cleanDir) : config.rootOwner;
    for (const file of manifestFilesFor(ownerCfg, langs)) {
      ownerStamps.push([`${dir}${file}`, stampOf(path.join(root, dir, file), true, clock)]);
    }
    if (langs.has("rust")) {
      for (const member of [...cargoWorkspaceMemberDirs(path.join(root, dir))].sort()) {
        const file = path.join(root, dir, member, "Cargo.toml");
        ownerStamps.push([path.relative(root, file), stampOf(file, true, clock)]);
      }
    }
  }
  const tools = toolDirStamps(false, langs, clock);
  const containers = containerStamps(root, config.spec, langs, clock);
  const rootFiles = rootFilesForLangs(langs);
  const configStamps: [string, string][] = [
    ["vibestack.json", stampOf(path.join(root, "vibestack.json"), true, clock)],
    ...rootFiles
      .filter((name) => name === "package.json" || fs.existsSync(path.join(root, name)))
      .map((name): [string, string] => [name, stampOf(path.join(root, name), true, clock)]),
  ];
  const key = sha(
    "gen-manifest-v3",
    import.meta.dirname,
    JSON.stringify(tools),
    JSON.stringify(quintStamps),
    JSON.stringify(config.spec),
    JSON.stringify(configStamps),
    JSON.stringify(specStamps),
    JSON.stringify(ownerStamps),
    JSON.stringify(containers),
  );
  return { key, dirs, maxCtimeMs: clock.maxCtimeMs };
}

export function writeGenManifest(root: string, beforeKey: string, startedAtMs: number): void {
  try {
    const after = genManifestInputs(root);
    if (!after || after.key !== beforeKey || after.maxCtimeMs >= startedAtMs) return;
    const clock = { maxCtimeMs: 0 };
    const outputs = after.dirs.map((dir) => ({ dir, entries: snapshotGenDir(path.join(root, dir, "gen"), dir === "", clock) }));
    const manifestPath = path.join(cacheDirectory(root), "gen-manifest.json");
    const manifest: GenManifest = { version: GEN_MANIFEST_VERSION, key: after.key, outputs };
    writeWhole(manifestPath, JSON.stringify(manifest));
  } catch { /* best-effort manifest write */ }
}

export function tryFastGen(root: string): boolean {
  let cacheDir: string;
  try { cacheDir = cacheDirectory(root); } catch { return false; }
  const manifestPath = path.join(cacheDir, "gen-manifest.json");
  if (!fs.existsSync(manifestPath)) return false;
  const lockFile = path.join(cacheDir, "lock");
  const release = tryLock(lockFile);
  if (typeof release === "number") return false;
  try {
    const before = genManifestInputs(root);
    if (!before || before.maxCtimeMs >= performance.timeOrigin) return false;
    const saved = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<GenManifest>;
    if (saved.version !== GEN_MANIFEST_VERSION || saved.key !== before.key || !Array.isArray(saved.outputs)) return false;
    const outClock = { maxCtimeMs: 0 };
    const actual = before.dirs.map((dir) => ({ dir, entries: snapshotGenDir(path.join(root, dir, "gen"), dir === "", outClock) }));
    if (outClock.maxCtimeMs >= performance.timeOrigin) return false;
    return sameManifestOutputs(saved.outputs, actual);
  } catch {
    return false;
  } finally {
    release();
  }
}

function snapshotTree(dir: string, recursive: boolean, skipNames: ReadonlySet<string>, clock?: { maxCtimeMs: number }): [string, string][] | null | undefined {
  const rootInfo = statInfo(dir, false);
  if (!rootInfo) return null;
  if (rootInfo.isLink || !rootInfo.isDir) return undefined;
  if (clock && rootInfo.ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = rootInfo.ctimeMs;
  const entries: [string, string][] = [];
  const walk = (folder: string, prefix: string): boolean => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if ((prefix === "" && skipNames.has(item.name)) || SKIP_DIRS.has(item.name)) continue;
      const full = path.join(folder, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isSymbolicLink()) {
        const stamped = stampEntrySafe(full, clock);
        if (stamped === undefined) return false;
        entries.push([rel, stamped]);
      } else if (item.isDirectory()) {
        entries.push([`${rel}/`, "d"]);
        if (recursive && !walk(full, rel)) return false;
      } else {
        entries.push([rel, stampOf(full, false, clock)]);
      }
    }
    return true;
  };
  return walk(dir, "") ? entries : undefined;
}

const SKIP_ROOT_GEN = new Set(["traces", "proof"]);
const SKIP_PROOF_SHARED = new Set([".shared"]);
const SKIP_NONE = new Set<string>();

function skipSetFor(dir: string, root: string): ReadonlySet<string> {
  if (dir === path.join(root, "gen")) return SKIP_ROOT_GEN;
  if (dir === path.join(root, "gen", "proof")) return SKIP_PROOF_SHARED;
  return SKIP_NONE;
}

function checkEnvKey(frozen: boolean): string {
  return sha(
    frozen ? "frozen" : "normal",
    process.execPath,
    process.version,
    process.platform,
    process.arch,
    ...CHECK_ENV_KEYS.map((k) => `${k}=${process.env[k] ?? ""}`),
  );
}

function hasRootOwnedSpec(root: string, specConfig: ResolvedVibestackConfig["spec"]): boolean {
  const specRoot = path.join(root, specConfig.dir);
  if (!fs.existsSync(specRoot)) return false;
  const claimed = new Set(Object.values(specConfig.owners).filter(Boolean));
  for (const item of fs.readdirSync(specRoot, { withFileTypes: true })) {
    if (isExcludedSpecPath(`${specConfig.dir}/${item.name}`, specConfig)) continue;
    if (item.isFile() && item.name.endsWith(".md")) return true;
    if (item.isDirectory()) {
      if (Object.hasOwn(specConfig.owners, item.name)) {
        if (!specConfig.owners[item.name]) return true;
        continue;
      }
      const hasConventional = [`apps/${item.name}`, `packages/${item.name}`].some(
        (dir) => !claimed.has(dir) && isUnownedConventionalDir(root, dir, specConfig.dir),
      );
      if (!hasConventional) return true;
    }
  }
  return false;
}

function hasSrcIndexHtml(dir: string): boolean {
  const srcDir = path.join(dir, "src");
  if (!fs.existsSync(srcDir)) return false;
  const stack = [srcDir];
  while (stack.length) {
    const current = stack.pop()!;
    let items: fs.Dirent[];
    try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const item of items) {
      if (item.isFile() && item.name === "index.html") return true;
      if (item.isDirectory() && !SKIP_DIRS.has(item.name)) stack.push(path.join(current, item.name));
    }
  }
  return false;
}

function ownerHasExploreSetup(ownerDir: string, owner: ResolvedOwnerConfig): boolean {
  if (fastManifestText(owner.stages.explore) === "skip") return false;
  if (owner.explore?.command || owner.explore?.url || owner.explore?.page) return true;
  if (fs.existsSync(path.join(ownerDir, "index.html"))) return true;
  if (fs.existsSync(path.join(ownerDir, "test", "bombadil.ts")) || fs.existsSync(path.join(ownerDir, "tests", "bombadil.ts"))) return true;
  if (hasSrcIndexHtml(ownerDir)) return true;
  if (fastManifestText(owner.lang) !== "vibelang" && fastManifestText(owner.lang) !== "ts") {
    return NON_TS_PAGE_CANDIDATES.some((rel) => fs.existsSync(path.join(ownerDir, rel)));
  }
  return false;
}

function activeTargetOwners(root: string, config: ResolvedVibestackConfig, knownDirs?: readonly string[]): {
  langs: Set<TargetLang>;
  owners: { lang: TargetLang; relDir: string; absDir: string }[];
  hasExplore: boolean;
} {
  const langs = new Set<TargetLang>();
  const owners: { lang: TargetLang; relDir: string; absDir: string }[] = [];
  const seen = new Set<string>();
  let hasExplore = false;
  const record = (lang: TargetLang, relDir: string) => {
    langs.add(lang);
    const key = `${lang}\0${relDir}`;
    if (seen.has(key)) return;
    seen.add(key);
    owners.push({ lang, relDir, absDir: relDir ? path.join(root, relDir) : root });
  };

  const declared = Object.values(config.spec.ownerConfigs);
  const byDir = ownerConfigByDir(config.spec);
  const hasExplicitRoot = declared.some((owner) => owner.dir === "");
  const hasRootManifest = hasAnyOwnerManifest(root, manifestFilesFor(config.rootOwner));
  const hasRootSpec = hasRootOwnedSpec(root, config.spec);

  for (const owner of declared) {
    const ownerDir = owner.dir ? path.join(root, owner.dir) : root;
    if (!hasExplore && ownerHasExploreSetup(ownerDir, owner)) hasExplore = true;
    for (const lang of owner.targets) record(lang, owner.dir);
  }
  for (const dir of knownDirs ?? fastCodeDirs(root, config.spec)) {
    const cleanDir = dir.replace(/\/+$/, "");
    if (!cleanDir || byDir.has(cleanDir)) continue;
    const ownerCfg = ownerConfigFor(root, dir);
    if (!hasExplore && ownerHasExploreSetup(path.join(root, cleanDir), ownerCfg)) hasExplore = true;
    for (const lang of ownerCfg.targets) record(lang, cleanDir);
  }
  if (declared.length === 0 || hasExplicitRoot || hasRootSpec || hasRootManifest) {
    if (declared.length === 0) {
      const detected = detectOwnerLang(root);
      if (detected) record(detected, "");
    }
    if (!hasExplore && ownerHasExploreSetup(root, config.rootOwner)) hasExplore = true;
    for (const lang of config.rootOwner.targets) record(lang, "");
  }
  return { langs, owners, hasExplore };
}

function collectToolchainStamps(
  root: string,
  includeExplore: boolean,
  active: ReturnType<typeof activeTargetOwners>,
  clock?: { maxCtimeMs: number },
): [string, string][] | undefined {
  const quint = quintFastStamps(root, clock);
  if (!quint) return undefined;
  const { langs, owners, hasExplore } = active;
  const hasVibelang = langs.has("vibelang");
  const hasTsLike = hasVibelang || langs.has("ts");

  const entries: [string, string][] = [
    ["quint", sha(...quint)],
    ["workspace:members", sha(...workspaceMemberDirs(root))],
    ...evaluatorFastStamps(clock),
  ];

  if (hasTsLike) {
    const lsc = lscFastStamps(root, clock);
    if (!lsc) return undefined;
    entries.push(...lsc);
  }

  entries.push(...dafnyFastStamps(root, clock));
  if (hasVibelang) entries.push(binFastStamp("vibelang", root, clock));
  if (hasTsLike) entries.push(binFastStamp("tsc", root, clock));
  if (includeExplore && hasExplore) {
    entries.push(["page:environment", pageEnvironment()], binFastStamp("bombadil", root, clock), ...chromiumFastStamps(root, clock));
  }

  for (const { lang, relDir, absDir } of owners.sort((a, b) => a.lang.localeCompare(b.lang) || a.relDir.localeCompare(b.relDir))) {
    if (!POLYGLOT_TARGET_MANIFESTS[lang] || !fs.existsSync(absDir)) continue;
    entries.push([`target:${lang}:${relDir || "."}:environment`, targetEnvironment(lang)]);
    const stamps = collectTargetFastStamps(lang, absDir, root, clock);
    for (const [k, v] of stamps) {
      entries.push([`target:${lang}:${relDir || "."}:${k}`, v]);
    }
  }

  return entries;
}

function collectWatchedTargets(
  root: string,
  dirs: readonly string[],
  specConfig: ResolvedVibestackConfig["spec"],
  workspaceDepDirs: readonly string[],
  activeLangs: ReadonlySet<TargetLang>,
): { trees: [string, boolean][]; extra: string[] } {
  const specDir = specConfig.dir;
  const byDir = ownerConfigByDir(specConfig);
  const containers = containerDirsOf(root, specConfig);
  const containerSet = new Set(containers);
  const hasCargoLang = activeLangs.has("rust") || activeLangs.has("solana");
  const hasTsLike = activeLangs.has("vibelang") || activeLangs.has("ts");
  const trees: [string, boolean][] = [];
  const seenTrees = new Set<string>();
  const addTree = (dir: string, recursive: boolean) => {
    const abs = path.resolve(dir);
    const key = `${abs}\0${recursive ? 1 : 0}`;
    if (!seenTrees.has(key)) { seenTrees.add(key); trees.push([abs, recursive]); }
  };
  const extra: string[] = [];
  const seenExtra = new Set<string>();
  const addExtra = (file: string) => {
    const abs = path.resolve(file);
    if (!seenExtra.has(abs)) { seenExtra.add(abs); extra.push(abs); }
  };
  addTree(root, false);
  for (const container of containers) addTree(path.join(root, container), false);
  addTree(path.join(root, specDir), true);
  addTree(path.join(root, "prototype"), true);
  addTree(path.join(root, "gen"), true);
  addTree(path.join(root, "gen", "proof"), true);
  const rootSpecTop = specDir.split("/")[0];
  const declaredOwnerDirs = new Set(Object.values(specConfig.owners).filter(Boolean));
  for (const dir of dirs) {
    const base = path.join(root, dir);
    addTree(base, false);
    addExtra(path.join(base, "test", "__traces__", "bombadil"));
    if (dir) addTree(path.join(base, "gen"), true);
    if (fs.existsSync(base)) {
      const cargoMembers = hasCargoLang ? cargoWorkspaceMemberDirs(base) : new Set<string>();
      for (const item of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!item.isDirectory() || SKIP_DIRS.has(item.name) || item.name === "gen") continue;
        if (!dir && (containerSet.has(item.name) || item.name === rootSpecTop)) continue;
        const relFromRoot = dir ? `${dir}${item.name}` : item.name;
        const isCargoMember = cargoMembers.has(item.name)
          && !declaredOwnerDirs.has(relFromRoot)
          && !fs.existsSync(path.join(base, item.name, specDir));
        if (!isCargoMember && hasAnyOwnerManifest(path.join(base, item.name))) continue;
        addTree(path.join(base, item.name), true);
      }
    }
  }
  const ownerCandidates = new Set<string>(Object.values(specConfig.owners).filter(Boolean));
  for (const container of containers) {
    const dir = path.join(root, container);
    if (!fs.existsSync(dir)) continue;
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.isDirectory() || SKIP_DIRS.has(item.name)) continue;
      ownerCandidates.add(`${container}/${item.name}`);
    }
  }
  for (const candidate of [...ownerCandidates].sort()) {
    for (const file of manifestFilesFor(byDir.get(candidate), activeLangs)) {
      addExtra(path.join(root, candidate, file));
    }
    addExtra(path.join(root, candidate, specDir));
  }
  const absRoot = path.resolve(root);
  for (const dep of [...new Set(workspaceDepDirs)].sort()) {
    const absDep = path.resolve(dep);
    if (absDep !== absRoot) addTree(absDep, true);
  }
  const rootFiles = rootFilesForLangs(activeLangs);
  for (let up = path.resolve(root); ; up = path.dirname(up)) {
    for (const name of rootFiles) {
      addExtra(path.join(up, name));
    }
    if (hasTsLike) {
      addExtra(path.join(up, "node_modules", ".modules.yaml"));
    }
    if (fs.existsSync(path.join(up, ".git")) || up === path.dirname(up)) break;
  }
  return { trees, extra };
}

const isOutputTree = (dir: string, realRoot: string) => {
  const rel = path.relative(realRoot, dir).split(path.sep);
  return rel[0] === "gen" || rel.at(-1) === "gen";
};

export function writeCheckManifest(
  root: string,
  dirs: readonly string[],
  specConfig: ResolvedVibestackConfig["spec"],
  workspaceDepDirs: readonly string[],
  results: Result[],
  next: string,
  checkStartedAtMs: number,
  extraObservedFiles: readonly string[] = [],
  includeExplore = true,
  frozen = false,
): void {
  if (process.env.VIBESTACK_NO_CHECK_MANIFEST) return;
  try {
    const realRoot = fs.realpathSync(root);
    const config = loadConfig(realRoot);
    const active = activeTargetOwners(realRoot, config, dirs);
    const clock = { maxCtimeMs: 0 };
    const toolStamps = toolDirStamps(true, active.langs, clock);
    const toolchainStamps = collectToolchainStamps(realRoot, includeExplore, active, clock);
    if (!toolchainStamps) return;
    const { trees, extra } = collectWatchedTargets(realRoot, dirs, specConfig, workspaceDepDirs, active.langs);
    const seenExtra = new Set(extra);
    for (const f of extraObservedFiles) {
      const abs = path.resolve(f);
      if (!seenExtra.has(abs)) { seenExtra.add(abs); extra.push(abs); }
    }
    const watchedTrees: CheckManifest["watchedTrees"] = [];
    for (const [dir, recursive] of trees) {
      const snapped = snapshotTree(dir, recursive, skipSetFor(dir, realRoot), isOutputTree(dir, realRoot) ? undefined : clock);
      if (snapped === undefined) return;
      watchedTrees.push([dir, recursive, snapped]);
    }
    const extraFiles: [string, string][] = extra.sort().map((file) => [file, stampOf(file, true, clock)]);
    if (clock.maxCtimeMs >= checkStartedAtMs) return;
    const manifest: CheckManifest = {
      version: CHECK_MANIFEST_VERSION,
      root: realRoot,
      toolDir: import.meta.dirname,
      envKey: checkEnvKey(frozen),
      includeExplore,
      toolStamps,
      toolchainStamps,
      watchedTrees,
      extraFiles,
      results,
      next,
    };
    writeWhole(path.join(cacheDirectory(root), "check-manifest.json"), JSON.stringify(manifest));
  } catch { /* best-effort manifest write */ }
}

export function tryFastCheck(root: string, frozen = false): { ok: true; results: Result[]; next: string } | undefined {
  if (process.env.VIBESTACK_NO_CHECK_MANIFEST || process.env.SPEC_TESTS) return undefined;
  if (pendingNotes(root)) return undefined;
  let cacheDir: string;
  try { cacheDir = cacheDirectory(root); } catch { return undefined; }
  const manifestPath = path.join(cacheDir, "check-manifest.json");
  if (!fs.existsSync(manifestPath)) return undefined;
  const lockFile = path.join(cacheDir, "lock");
  const release = tryLock(lockFile);
  if (typeof release === "number") return undefined;
  try {
    const realRoot = fs.realpathSync(root);
    const saved = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<CheckManifest>;
    if (
      saved.version !== CHECK_MANIFEST_VERSION
      || saved.root !== realRoot
      || saved.toolDir !== import.meta.dirname
      || saved.envKey !== checkEnvKey(frozen)
      || typeof saved.includeExplore !== "boolean"
      || !Array.isArray(saved.toolStamps)
      || !Array.isArray(saved.toolchainStamps)
      || !Array.isArray(saved.watchedTrees)
      || !Array.isArray(saved.extraFiles)
      || !Array.isArray(saved.results)
      || saved.results.some((r) => r?.ok !== true || typeof r.stage !== "string" || typeof r.summary !== "string" || typeof r.detail !== "string")
      || saved.next !== "all green"
    ) return undefined;
    const clock = { maxCtimeMs: 0 };
    const config = loadConfig(realRoot);
    const active = activeTargetOwners(realRoot, config);
    const tools = toolDirStamps(true, active.langs, clock);
    if (!sameEntries(saved.toolStamps, tools)) return undefined;
    const toolchain = collectToolchainStamps(realRoot, saved.includeExplore, active, clock);
    if (!toolchain || !sameEntries(saved.toolchainStamps, toolchain)) return undefined;
    for (const [file, expected] of saved.extraFiles) {
      if (stampOf(file, true, clock) !== expected) return undefined;
    }
    for (const [dir, recursive, expected] of saved.watchedTrees) {
      const actual = snapshotTree(dir, recursive, skipSetFor(dir, realRoot), clock);
      if (actual === undefined) return undefined;
      if (expected === null || actual === null) {
        if (expected !== actual) return undefined;
      } else if (!sameEntries(expected, actual)) {
        return undefined;
      }
    }
    if (clock.maxCtimeMs >= performance.timeOrigin) return undefined;
    const tracesDir = path.join(realRoot, "gen", "traces");
    if (fs.existsSync(tracesDir)) fs.rmSync(tracesDir, { recursive: true, force: true });
    return { ok: true, results: saved.results, next: saved.next };
  } catch {
    return undefined;
  } finally {
    release();
  }
}

export function showFast(r: Pick<Result, "ok" | "summary" | "detail"> & { stage: string }): string {
  return `${fastManifestText(r.stage) === "skipped" ? "-" : r.ok ? "✓" : "✗"} ${fastManifestText(r.stage).padEnd(9)} ${r.summary}${r.detail ? "\n" + r.detail.trimEnd() : ""}`;
}
