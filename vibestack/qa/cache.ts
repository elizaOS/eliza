import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type DefaultTreeAdapterMap, parse } from "parse5";
import { parse as parseToml } from "smol-toml";
import type * as TS from "typescript";
import { isRecord, loadConfig, OWNER_MANIFEST_FILES } from "../config.ts";
import { DEFAULT_MANIFEST_PATH } from "../emulate/registry.ts";
import { stampsMatchRestored } from "../installed.ts";
import { isStd, located, readSpecs, specFiles, type Spec } from "../parse.ts";
import { dependencies } from "../review.ts";
import { formatStamp, tryLock, writeWhole } from "../run.ts";
import { cargoInputs, untrackedRustInput } from "../targets/rust-inputs.ts";
import { rustSettingsFiles, targetEnvironment } from "../targets/stamps.ts";
import { PYTEST_CONFIG_FILES, pytestPlugins, pythonImports, scanPythonLines } from "../testing/python-evidence.ts";
import { VITEST_CONFIG_NAMES } from "../testing/typescript-evidence.ts";
import { resolveRustInclude, rustCodeLines, rustIncludes, rustModules, rustPaths, rustTestModule } from "../testing/rust-lex.ts";
import {
  fileCitations,
  fileDigestIfExists,
  filesUnder,
  findGitTopLevel,
  jvmSource,
  lockSliceDigest,
  manifest,
  nodeTestEnvironment,
  packageCode,
  packageManager,
  parseTomlStringArray,
  tsApi,
  workspacePackages,
  testEnvDigest,
  workspaceTestFiles,
  type Citation,
} from "../util.ts";
import {
  attachCitationsToStories,
  discoverCodeDirs,
  extractStoriesFromSpecs,
  findStories,
  gradleTarget,
  readPnpmWorkspaceDirs,
  longestCodeDirPrefix,
  type QaStory,
  type QaStorySpecBase,
} from "./stories.ts";

export const QA_SCHEMA_VERSION = 1 as const;
export const QA_INDEX_VERSION = 7 as const;
export const QA_CACHE_DIR = ".cache/qa";
export const QA_RECEIPTS_FILE = ".cache/qa/receipts.json";
export const QA_INDEX_FILE = ".cache/qa/index.json";
export const DEFAULT_EMULATOR_MANIFEST = DEFAULT_MANIFEST_PATH;

export type QaReceiptStatus = "pass" | "fail";
export type QaStoryPlanStatus = "cached" | "stale" | "failed" | "new" | "uncovered";

export interface QaReceipt {
  manual?: boolean;
  storyId: string;
  fingerprint: string;
  status: QaReceiptStatus;
  recordedAt: string;
  branch: string;
  durationMs?: number;
  testFiles?: string[];
  evidenceDir?: string;
  note?: string;
}

export interface QaReceiptStore {
  version: typeof QA_SCHEMA_VERSION;
  defaultBranch: string;
  branches: Record<string, Record<string, QaReceipt>>;
}

interface WorkspacePkgInfo {
  readonly name: string;
  readonly relDir: string;
  readonly absDir: string;
  readonly exports?: unknown;
  readonly main?: string;
  readonly module?: string;
}

interface QaCachedSpecStory extends QaStorySpecBase {
  specSectionHash: string;
}

interface QaSpecIndexCache {
  specDir: string;
  configStamps: Record<string, string>;
  specStamps: Record<string, string>;
  stories: QaCachedSpecStory[];
}

interface QaCachedFileEntry {
  stamp: string;
  settled: boolean;
  sha256: string;
  citationsSpecDir?: string;
  citations?: Citation[];
  workspaceSig?: string;
  directImports?: string[];
  scriptAliases?: [string, string | null][];
  hasUnresolvedImport?: boolean;
}

interface QaDiskIndex {
  version: typeof QA_INDEX_VERSION;
  specIndex?: QaSpecIndexCache;
  files: Record<string, QaCachedFileEntry>;
}

interface QaDiskIndexState {
  readonly previousText?: string;
  readonly index: QaDiskIndex;
  readonly nowNs: bigint;
  dirty: boolean;
}

/** Per-call memoization state shared across stories in `planQa` (zero behavioral change). */
export interface QaFingerprintMemo {
  readonly root?: string;
  readonly specs?: readonly Spec[];
  readonly specsByFile: Map<string, Spec>;
  readonly ownerRulesBySpec: Map<string, Map<string, Spec["rules"][number]>>;
  readonly specSectionHashes: Map<string, string>;
  readonly fileExists: Map<string, boolean>;
  readonly fileStamps: Map<string, { stamp: string; settled: boolean } | null>;
  readonly realPaths: Map<string, string | null>;
  readonly directImports: Map<string, readonly string[]>;
  unresolvedInput?: Map<string, string>;
  readonly closures: Map<string, { files: readonly string[]; codeChunk: string }>;
  readonly fileDigests: Map<string, string>;
  readonly emulators: Map<string, {
    files: readonly string[];
    chunk: string;
  }>;
  readonly lockSlices: Map<string, string>;
  scriptConfigurations?: Map<string, readonly string[]>;
  workspaceTestFiles?: Map<string, readonly string[] | undefined>;
  scriptResolvers?: Map<string, ((specifier: string, file: string) => string | null) | null>;
  readonly configChunks: Map<string, { configFiles: string[]; configChunk: string; configIssue?: string }>;
  readonly fileIds: Map<string, number>;
  readonly idToFile: string[];
  readonly idToDigestLine: (string | undefined)[];
  readonly idToDirectIds: (readonly number[] | undefined)[];
  readonly idToPkgIdx: number[];
  workspaceList?: WorkspacePkgInfo[];
  workspaceMap?: Map<string, WorkspacePkgInfo>;
  workspaceImports?: Map<string, readonly string[]>;
  workspaceSig?: string;
  codeDirs?: readonly string[];
  solidityRemappings?: Map<string, readonly [string, string][]>;
  pythonPaths?: Map<string, readonly string[]>;
  pytestSettings?: Map<string, PytestSettings | undefined>;
  cargoPackageNames?: Map<string, string | null>;
  cargoWorkspaceCrates?: Map<string, string>;
  targetModuleFiles?: Map<string, readonly string[]>;
  lockFile?: string | null;
  disk?: QaDiskIndexState;
  visitMarks?: Uint32Array;
  visitEpoch?: number;
}

/** Create a fresh per-call memoization context for fingerprinting many stories against one snapshot. */
export function createQaFingerprintMemo(specs?: readonly Spec[], root?: string): QaFingerprintMemo {
  const specsByFile = new Map<string, Spec>();
  if (specs) {
    for (const spec of specs) specsByFile.set(spec.file, spec);
  }
  return {
    ...(root ? { root: fs.realpathSync(path.resolve(root)) } : {}),
    specs,
    specsByFile,
    ownerRulesBySpec: new Map(),
    specSectionHashes: new Map(),
    fileExists: new Map(),
    fileStamps: new Map(),
    realPaths: new Map(),
    directImports: new Map(),
    closures: new Map(),
    fileDigests: new Map(),
    emulators: new Map(),
    lockSlices: new Map(),
    configChunks: new Map(),
    fileIds: new Map(),
    idToFile: [],
    idToDigestLine: [],
    idToDirectIds: [],
    idToPkgIdx: [],
  };
}

export interface StoryFingerprintOptions {
  /** Maximum local/workspace import hops from citing files (default: all reachable files). */
  maxImportDepth?: number;
  /** Path to emulator manifest relative to root (default: `emulators/manifest.json`). */
  emulatorManifest?: string;
  /** Optional pre-parsed specs to avoid reparsing when planning many stories. */
  specs?: readonly Spec[];
  /** Optional per-call memoization cache shared across stories in a single `planQa` pass. */
  memo?: QaFingerprintMemo;
}

export interface StoryFingerprintResult {
  fingerprint: string;
  unresolvedInput?: string;
  /** All files in the story's local & workspace source/test/QA import closure (POSIX relative to root). */
  closureFiles: string[];
  /** Emulator manifest + referenced emulator files included in the fingerprint. */
  emulatorFiles: string[];
  /** Complete set of repo-relative files whose edits affect this story. */
  trackedFiles: string[];
}

export interface QaPlanOptions {
  changed?: boolean;
  base?: string;
  story?: string;
  all?: boolean;
  noCache?: boolean;
  branch?: string;
  emulatorManifest?: string;
  maxImportDepth?: number;
}

export interface QaPlanEntry {
  story: QaStory;
  status: QaStoryPlanStatus;
  selected: boolean;
  fingerprint: string;
  closureFiles: string[];
  emulatorFiles: string[];
  trackedFiles: string[];
  changedFiles: string[];
  receipt?: QaReceipt;
  reason: string;
}

export interface QaPlan {
  root: string;
  branch: string;
  defaultBranch: string;
  changedFiles: string[];
  unmappedChangedFiles: string[];
  warnings: string[];
  stories: QaPlanEntry[];
  selectedStories: QaPlanEntry[];
  selectedTestFiles: string[];
  summary: {
    total: number;
    cached: number;
    stale: number;
    failed: number;
    new: number;
    uncovered: number;
    selected: number;
  };
}

export interface RecordQaReceiptInput {
  manual?: boolean;
  storyId: string;
  fingerprint: string;
  status: QaReceiptStatus;
  durationMs?: number;
  testFiles?: string[];
  evidenceDir?: string;
  note?: string;
  branch?: string;
}

const SETTLE_NS = 3_000_000_000n;
const DEFAULT_BRANCH_CANDIDATES = ["main", "develop", "master"] as const;

const IMPORT_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vibe",
  ".vibex",
  ".json",
  ".css",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.vibe",
];

const KNOWN_EXACT_EXT_RE = /\.(?:[cm]?ts|tsx|vibex?|css|json|mjs|cjs)$/;
const FROM_IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?[^;"'=(]*?\s+from\s+(["'])([^"'\r\n]+)\1/g;
const SIDE_EFFECT_IMPORT_RE = /\bimport\s+(["'])([^"'\r\n]+)\1/g;
const CALL_IMPORT_RE = /\b(?:import|require)\s*\(\s*(["'])([^"'\r\n]+)\1/g;
const SCANNABLE_CODE_FILE = /\.(?:html?|[cm]?[jt]sx?|vibex?|rs|py|sol)$/;
const TARGET_MODULE_FILE = /\.(?:swift|kt|java)$/;
const IGNORED_UNMAPPED = /^(?:\.cache\/|\.spec-cache\/|\.studio\/|gen\/|spec\/lock\.json$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$|Cargo\.lock$|uv\.lock$|Package\.resolved$|gradle\.lockfile$|\.gitignore$)/;
const STORY_CONFIG_FILES = [
  "vibestack.json",
  "package.json",
  "tsconfig.json",
  "tsconfig.base.json",
  ...VITEST_CONFIG_NAMES,
  "Cargo.toml",
  "rust-toolchain.toml",
  "pyproject.toml",
  "foundry.toml",
  "remappings.txt",
  "Anchor.toml",
  "Package.swift",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
] as const;
const POLYGLOT_LOCK_FILES = [
  "Cargo.lock",
  "uv.lock",
  "Package.resolved",
  "gradle.lockfile",
] as const;

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function toNullProtoRecord<T>(src: Record<string, T> | undefined): Record<string, T> {
  const out = nullProtoRecord<T>();
  if (!src) return out;
  for (const [key, value] of Object.entries(src)) {
    out[key] = value;
  }
  return out;
}

function ownGet<T>(rec: Record<string, T> | undefined, key: string): T | undefined {
  return rec && Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function statStampMemo(absPath: string, memo: QaFingerprintMemo): { stamp: string; settled: boolean } | null {
  const cached = memo.fileStamps.get(absPath);
  if (cached !== undefined) return cached;
  const stat = fs.statSync(absPath, { bigint: true, throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    memo.fileStamps.set(absPath, null);
    memo.fileExists.set(absPath, false);
    return null;
  }
  const nowNs = memo.disk?.nowNs ?? BigInt(Date.now()) * 1_000_000n;
  const changed = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  const info = { stamp: formatStamp(stat), settled: changed < nowNs - SETTLE_NS };
  memo.fileStamps.set(absPath, info);
  memo.fileExists.set(absPath, true);
  return info;
}

function isFileMemo(filePath: string, memo: QaFingerprintMemo): boolean {
  const cached = memo.fileExists.get(filePath);
  if (cached !== undefined) return cached;
  const result = isFile(filePath);
  memo.fileExists.set(filePath, result);
  return result;
}

function realPathMemo(filePath: string, memo: QaFingerprintMemo): string | null {
  const cached = memo.realPaths.get(filePath);
  if (cached !== undefined) return cached;
  let result: string | null;
  try {
    result = fs.realpathSync(filePath);
  } catch {
    result = null;
  }
  memo.realPaths.set(filePath, result);
  return result;
}

function resolveGitDir(gitTop: string): string | undefined {
  const dotGit = path.join(gitTop, ".git");
  const stat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isDirectory()) return dotGit;
  if (stat.isFile()) {
    try {
      const content = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(content);
      if (match) return path.resolve(gitTop, match[1].trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveGitCommonDir(gitDir: string): string {
  const commonFile = path.join(gitDir, "commondir");
  if (isFile(commonFile)) {
    try {
      return path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim());
    } catch {
      return gitDir;
    }
  }
  return gitDir;
}

function gitRun(cwd: string, args: string[]): string | undefined {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 24 });
  if (res.error || res.status !== 0) return undefined;
  return res.stdout;
}

function envBranchFallback(): string {
  const candidate =
    process.env.VIBESTACK_REMOTE_BRANCH?.trim()
    || process.env.GITHUB_HEAD_REF?.trim()
    || process.env.GITHUB_REF_NAME?.trim();
  return candidate || "default";
}

/** Current git branch name, falling back to remote/CI env vars or `"default"` when outside a git repo or detached. */
export function getCurrentBranch(root: string): string {
  const gitTop = findGitTopLevel(root);
  if (!gitTop) return envBranchFallback();
  const gitDir = resolveGitDir(gitTop);
  if (gitDir) {
    const headFile = path.join(gitDir, "HEAD");
    if (isFile(headFile)) {
      try {
        const head = fs.readFileSync(headFile, "utf8").trim();
        if (head.startsWith("ref: refs/heads/")) return head.slice("ref: refs/heads/".length);
        return envBranchFallback();
      } catch { /* fall through to git CLI */ }
    }
  }
  const out = gitRun(gitTop, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (!out || out === "HEAD") return envBranchFallback();
  return out;
}

/** Detect the repository's default branch (`origin/HEAD`, `main`, `develop`, or `master`), falling back to `"main"`. */
export function getDefaultBranch(root: string): string {
  const gitTop = findGitTopLevel(root);
  if (!gitTop) return "main";
  const gitDir = resolveGitDir(gitTop);
  if (gitDir) {
    const commonDir = resolveGitCommonDir(gitDir);
    const originHead = path.join(commonDir, "refs", "remotes", "origin", "HEAD");
    if (isFile(originHead)) {
      try {
        const ref = fs.readFileSync(originHead, "utf8").trim();
        const match = /^ref:\s*refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
        if (match) return match[1];
      } catch { /* ignore */ }
    }
    for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
      if (isFile(path.join(commonDir, "refs", "heads", candidate))) return candidate;
    }
    const packedRefs = path.join(commonDir, "packed-refs");
    if (isFile(packedRefs)) {
      try {
        const text = fs.readFileSync(packedRefs, "utf8");
        for (const candidate of DEFAULT_BRANCH_CANDIDATES) {
          if (text.includes(` refs/heads/${candidate}\n`) || text.endsWith(` refs/heads/${candidate}`)) {
            return candidate;
          }
        }
      } catch { /* ignore */ }
    }
  }
  const current = getCurrentBranch(root);
  return current === "default" ? "main" : current;
}

function collectChangedFiles(
  root: string,
  baseRef?: string,
  options: { autoDetected?: boolean } = {},
): { files: string[]; warning?: string } {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const gitTop = findGitTopLevel(resolvedRoot);
  if (!gitTop) {
    return baseRef && !options.autoDetected
      ? { files: [], warning: `--base "${baseRef}" ignored because ${resolvedRoot} is not inside a git repository` }
      : { files: [] };
  }

  const changed = new Set<string>();
  const addPath = (entry: string) => {
    if (!entry) return;
    const abs = path.resolve(gitTop, entry);
    const rel = toPosix(path.relative(resolvedRoot, abs));
    if (!rel || rel === "." || rel.startsWith("../") || path.isAbsolute(rel)) return;
    if (rel.startsWith(".cache/") || rel.startsWith(".spec-cache/")) return;
    changed.add(rel);
  };

  const statusOut = gitRun(gitTop, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (statusOut) {
    const tokens = statusOut.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;
      const x = token[0];
      const y = token[1];
      addPath(token.slice(3));
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        const orig = tokens[++i];
        if (orig) addPath(orig);
      }
    }
  }

  let warning: string | undefined;
  if (baseRef) {
    const refsToTry = options.autoDetected && baseRef.startsWith("origin/")
      ? [baseRef, baseRef.slice("origin/".length)]
      : [baseRef];
    let diffOut: string | undefined;
    for (const candidate of refsToTry) {
      diffOut = gitRun(gitTop, ["diff", "--name-only", "-z", `${candidate}...HEAD`])
        ?? gitRun(gitTop, ["diff", "--name-only", "-z", `${candidate}..HEAD`]);
      if (diffOut !== undefined) break;
    }
    if (diffOut !== undefined) {
      for (const entry of diffOut.split("\0")) addPath(entry);
    } else {
      const fetchName = baseRef.replace(/^origin\//, "");
      warning = `git diff against base ref "${baseRef}" failed (missing ref or shallow clone — run \`git fetch origin ${fetchName}\`)`;
    }
  }

  return { files: [...changed].sort(), ...(warning ? { warning } : {}) };
}

/**
 * Inspect git status/diff (staged, unstaged, untracked, and optional `baseRef...HEAD`).
 * Returns an empty list cleanly when `root` is not inside a git repository.
 */
export function getChangedFiles(root: string, baseRef?: string): string[] {
  return collectChangedFiles(root, baseRef).files;
}

function indexPath(root: string): string {
  return path.join(path.resolve(root), QA_INDEX_FILE);
}

function readDiskIndex(root: string): QaDiskIndexState {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const empty: QaDiskIndex = { version: QA_INDEX_VERSION, files: nullProtoRecord<QaCachedFileEntry>() };
  const file = indexPath(root);
  if (!isFile(file)) return { index: empty, nowNs, dirty: false };
  try {
    const previousText = fs.readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(previousText);
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as { version?: unknown }).version !== QA_INDEX_VERSION
      || typeof (parsed as { files?: unknown }).files !== "object"
      || (parsed as { files?: unknown }).files === null
    ) {
      return { index: empty, nowNs, dirty: false };
    }
    const raw = parsed as QaDiskIndex;
    const index: QaDiskIndex = {
      version: QA_INDEX_VERSION,
      files: toNullProtoRecord(raw.files),
      ...(raw.specIndex && typeof raw.specIndex === "object"
        ? {
            specIndex: {
              ...raw.specIndex,
              configStamps: toNullProtoRecord(raw.specIndex.configStamps),
              specStamps: toNullProtoRecord(raw.specIndex.specStamps),
            },
          }
        : {}),
    };
    return { index, nowNs, previousText, dirty: false };
  } catch {
    return { index: empty, nowNs, dirty: false };
  }
}

function writeDiskIndex(root: string, state: QaDiskIndexState): void {
  if (!state.dirty) return;
  try {
    const nextText = JSON.stringify(state.index);
    if (nextText !== state.previousText) writeWhole(indexPath(root), nextText);
    state.dirty = false;
  } catch {
    // Cache persistence is best-effort (e.g. read-only checkouts).
  }
}

function toRelWithinRoot(root: string, absPath: string): string | undefined {
  const rel = toPosix(path.relative(root, absPath));
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return undefined;
  return rel;
}

function readCachedFileBuffer(
  root: string,
  absPath: string,
  memo: QaFingerprintMemo,
): { sha256: string; buf?: Buffer; stampInfo: { stamp: string; settled: boolean } | null; diskEntry?: QaCachedFileEntry } {
  const rel = toRelWithinRoot(root, absPath);
  const stampInfo = statStampMemo(absPath, memo);
  if (!stampInfo) {
    memo.fileDigests.set(absPath, "");
    return { sha256: "", stampInfo: null };
  }
  const disk = memo.disk;
  const existing = rel && disk ? ownGet(disk.index.files, rel) : undefined;
  if (existing && existing.settled && existing.sha256 && stampsMatchRestored(existing.stamp, stampInfo.stamp)) {
    if (existing.stamp !== stampInfo.stamp) {
      existing.stamp = stampInfo.stamp;
      existing.settled = stampInfo.settled;
      disk!.dirty = true;
    }
    memo.fileDigests.set(absPath, existing.sha256);
    return { sha256: existing.sha256, stampInfo, diskEntry: existing };
  }
  const buf = fs.readFileSync(absPath);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  memo.fileDigests.set(absPath, sha256);
  if (rel && disk) {
    const preserve = Boolean(existing && existing.stamp === stampInfo.stamp && existing.sha256 === sha256);
    const next: QaCachedFileEntry = {
      ...(preserve ? existing : {}),
      stamp: stampInfo.stamp,
      settled: stampInfo.settled,
      sha256,
    };
    if (!preserve || existing!.settled !== stampInfo.settled) {
      disk.index.files[rel] = next;
      disk.dirty = true;
    }
    return { sha256, buf, stampInfo, diskEntry: next };
  }
  return { sha256, buf, stampInfo };
}

function fileDigestMemo(root: string, absPath: string, memo: QaFingerprintMemo): string {
  const cached = memo.fileDigests.get(absPath);
  if (cached !== undefined) return cached;
  if (memo.disk) {
    return readCachedFileBuffer(root, absPath, memo).sha256;
  }
  const digest = fileDigestIfExists(absPath);
  memo.fileDigests.set(absPath, digest);
  return digest;
}

function readWorkspacePackageDirs(root: string, codeDirs: readonly string[]): string[] {
  const dirs = new Set<string>();
  const tryAdd = (dir: string) => {
    const pkgPath = path.join(dir, "package.json");
    if (!isFile(pkgPath)) return;
    try {
      const real = fs.realpathSync(dir);
      if (!toRelWithinRoot(root, real)) return;
      dirs.add(real);
    } catch { /* ignore unreadable dirs */ }
  };

  for (const seed of [root, ...codeDirs.filter(Boolean).map((d) => path.join(root, d))]) {
    try {
      for (const pkg of workspacePackages(seed)) tryAdd(pkg.directory);
    } catch { /* ignore */ }
  }

  const wsDirs = readPnpmWorkspaceDirs(root);
  if (wsDirs !== undefined) {
    for (const rel of wsDirs) {
      tryAdd(path.join(root, rel));
    }
  } else {
    for (const parent of ["apps", "packages"]) {
      const absParent = path.join(root, parent);
      if (!fs.existsSync(absParent)) continue;
      try {
        for (const entry of fs.readdirSync(absParent, { withFileTypes: true })) {
          if (entry.isDirectory()) tryAdd(path.join(absParent, entry.name));
        }
      } catch { /* ignore */ }
    }
  }

  return [...dirs].sort();
}

export function packageNameWritten(value: string): boolean {
  return value.replace(/(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Co}|\p{Cn}|\p{M}|\p{Default_Ignorable_Code_Point}|[\u11a7\u11ff\u{16fe4}]|[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}])/gu, "").trim().length > 0;
}

function getWorkspaceMap(root: string, memo: QaFingerprintMemo): { map: Map<string, WorkspacePkgInfo>; sig: string } {
  if (memo.workspaceMap && memo.workspaceSig !== undefined) {
    return { map: memo.workspaceMap, sig: memo.workspaceSig };
  }
  const map = new Map<string, WorkspacePkgInfo>();
  const sigParts: string[] = ["ts-paths-v2"];
  memo.codeDirs ??= discoverCodeDirs(root);
  for (const absDir of readWorkspacePackageDirs(root, memo.codeDirs)) {
    const relDir = toPosix(path.relative(root, absDir));
    let pkg: Record<string, any>;
    try {
      pkg = manifest(absDir);
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || !packageNameWritten(pkg.name)) continue;
    const pkgName = pkg.name.trim();
    const pkgStamp = statStampMemo(path.join(absDir, "package.json"), memo)?.stamp ?? "";
    sigParts.push(`${pkgName}\0${relDir}\0${pkgStamp}`);
    map.set(pkgName, {
      name: pkgName,
      relDir,
      absDir,
      exports: pkg.exports,
      main: typeof pkg.main === "string" ? pkg.main : undefined,
      module: typeof pkg.module === "string" ? pkg.module : undefined,
    });
  }
  for (const dirRel of ["", ...memo.codeDirs]) {
    const absDir = dirRel ? path.join(root, dirRel) : root;
    for (const manifestName of ["Cargo.toml", "foundry.toml", ...PYTEST_CONFIG_FILES]) {
      const manifestAbs = path.join(absDir, manifestName);
      const st = statStampMemo(manifestAbs, memo);
      if (st) {
        if (PYTEST_CONFIG_FILES.has(manifestName)) sigParts.push("python-imports-v5");
        if (manifestName === "Cargo.toml") sigParts.push("rust-paths-v3", "rust-includes-v3");
        sigParts.push(`poly\0${dirRel}${manifestName}\0${st.stamp}\0${fileDigestMemo(root, manifestAbs, memo)}`);
      }
    }
  }
  const sig = createHash("sha256").update(sigParts.sort().join("\n")).digest("hex").slice(0, 16);
  memo.workspaceMap = map;
  memo.workspaceList = [...map.values()].sort((a, b) => b.relDir.length - a.relDir.length);
  memo.workspaceSig = sig;
  return { map, sig };
}

function internFileId(root: string, file: string, memo: QaFingerprintMemo): number {
  const existing = memo.fileIds.get(file);
  if (existing !== undefined) return existing;
  if (!memo.workspaceList) getWorkspaceMap(root, memo);
  const id = memo.idToFile.length;
  memo.fileIds.set(file, id);
  memo.idToFile.push(file);
  memo.idToDigestLine.push(undefined);
  memo.idToDirectIds.push(undefined);
  let pkgIdx = -1;
  const wsList = memo.workspaceList ?? [];
  for (let i = 0; i < wsList.length; i++) {
    if (file.startsWith(`${wsList[i].relDir}/`)) {
      pkgIdx = i;
      break;
    }
  }
  memo.idToPkgIdx.push(pkgIdx);
  return id;
}

function digestLineForId(root: string, id: number, memo: QaFingerprintMemo): string {
  let line = memo.idToDigestLine[id];
  if (line !== undefined) return line;
  const file = memo.idToFile[id];
  const digest = fileDigestMemo(root, path.join(root, file), memo);
  line = `\0CODE\0${file}\0${digest}`;
  memo.idToDigestLine[id] = line;
  return line;
}

function cargoTargets(root: string, file: string, memo: QaFingerprintMemo): string[] {
  const targets: string[] = [];
  const dir = path.dirname(path.join(root, file));
  if (file.endsWith(".rs")) {
    for (let base = dir; ; base = path.dirname(base)) {
      const manifest = path.join(base, "Cargo.toml");
      if (isFileMemo(manifest, memo)) targets.push(toPosix(path.relative(root, manifest)));
      if (base === root || base === path.dirname(base)) break;
    }
  } else if (path.basename(file) === "Cargo.toml") {
    const manifest = path.join(root, file);
    const issue = untrackedRustInput(root, manifest);
    if (issue) {
      (memo.unresolvedInput ??= new Map()).set(file, issue);
      return targets;
    }
    const { paths, library } = cargoInputs(manifest);
    for (const input of ["build.rs", library, ...paths.map((dep) => path.join(dep, "Cargo.toml"))]) {
      const candidate = path.resolve(dir, input);
      const target = resolveExactWithinRoot(root, candidate, memo);
      if (target) targets.push(target);
      else if (isFileMemo(candidate, memo)) (memo.unresolvedInput ??= new Map()).set(file, "external Cargo input in " + file);
    }
  }
  return targets;
}

function directImportIdsOf(root: string, id: number, memo: QaFingerprintMemo): readonly number[] {
  let ids = memo.idToDirectIds[id];
  if (ids !== undefined) return ids;
  const file = memo.idToFile[id];
  const targets = directImportsOf(root, file, memo);
  ids = targets.map((target) => internFileId(root, target, memo));
  if (file.endsWith(".rs") || file.endsWith("Cargo.toml")) {
    ids = [...ids, ...cargoTargets(root, file, memo).map((target) => internFileId(root, target, memo))];
  }
  memo.idToDirectIds[id] = ids;
  return ids;
}

function resolveLocalCandidate(root: string, candidateBase: string, memo: QaFingerprintMemo): string | undefined {
  const tryCandidates: string[] = [];

  if (isFileMemo(candidateBase, memo)) {
    tryCandidates.push(candidateBase);
  } else {
    const jsSwap = /\.([cm]?)js(x?)$/.exec(candidateBase);
    if (jsSwap) {
      const prefix = candidateBase.slice(0, jsSwap.index);
      const kind = jsSwap[1];
      const jsx = jsSwap[2];
      if (jsx) {
        tryCandidates.push(`${prefix}.${kind}tsx`, `${prefix}.vibex`);
      } else if (kind) {
        tryCandidates.push(`${prefix}.${kind}ts`);
      } else {
        tryCandidates.push(`${prefix}.ts`, `${prefix}.tsx`, `${prefix}.vibe`, `${prefix}.vibex`);
      }
    }
    if (!KNOWN_EXACT_EXT_RE.test(candidateBase)) {
      for (const suffix of IMPORT_SUFFIXES) {
        if (suffix) tryCandidates.push(candidateBase + suffix);
      }
    }
  }

  for (const candidate of tryCandidates) {
    if (!isFileMemo(candidate, memo)) continue;
    const real = realPathMemo(candidate, memo);
    if (real === null) continue;
    const rel = toPosix(path.relative(root, real));
    if (!rel || rel.startsWith("../") || path.isAbsolute(rel)) continue;
    if (rel.includes("/node_modules/") || rel.startsWith("node_modules/")) continue;
    if (rel.startsWith(".cache/") || rel.startsWith(".spec-cache/")) continue;
    return rel;
  }

  return undefined;
}

function resolveLocalImport(root: string, fromAbs: string, specifier: string, memo: QaFingerprintMemo): string | undefined {
  const cleanSpec = specifier.split(/[?#]/, 1)[0];
  return resolveLocalCandidate(root, path.resolve(path.dirname(fromAbs), cleanSpec), memo);
}

function pickExportTargets(node: unknown, out: string[]): void {
  if (typeof node === "string") {
    out.push(node);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [condition, target] of Object.entries(node)) {
    if (!condition.startsWith(".")) pickExportTargets(target, out);
  }
}

function resolvePackageExportPaths(pkg: WorkspacePkgInfo, subpath: string): string[] {
  const targets: string[] = [];
  const exp = pkg.exports;
  if (exp && typeof exp === "object" && Object.keys(exp).some((key) => key.startsWith("."))) {
    const rec = exp as Record<string, unknown>;
    if (Object.hasOwn(rec, subpath)) {
      pickExportTargets(rec[subpath], targets);
    } else {
      for (const [pattern, val] of Object.entries(rec)) {
        const star = pattern.indexOf("*");
        if (star < 0) continue;
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
          const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
          const raw: string[] = [];
          pickExportTargets(val, raw);
          for (const item of raw) targets.push(item.replaceAll("*", matched));
        }
      }
    }
  } else if (subpath === ".") pickExportTargets(exp, targets);

  if (targets.length === 0) {
    if (subpath === ".") {
      if (pkg.module) targets.push(pkg.module);
      if (pkg.main) targets.push(pkg.main);
      targets.push("./src/index.ts", "./src/index.tsx", "./src/index.vibe", "./index.ts");
    } else {
      const bare = subpath.slice(2);
      targets.push(subpath, `./src/${bare}`);
    }
  }

  return [...new Set(targets)];
}

function resolveWorkspaceImport(
  root: string,
  specifier: string,
  workspaceMap: Map<string, WorkspacePkgInfo>,
  memo: QaFingerprintMemo,
): string[] {
  const cleanSpec = specifier.split(/[?#]/, 1)[0];
  let pkgName: string;
  let rest = "";
  if (cleanSpec.startsWith("@")) {
    const firstSlash = cleanSpec.indexOf("/");
    if (firstSlash < 0) return [];
    const secondSlash = cleanSpec.indexOf("/", firstSlash + 1);
    if (secondSlash < 0) {
      pkgName = cleanSpec;
    } else {
      pkgName = cleanSpec.slice(0, secondSlash);
      rest = cleanSpec.slice(secondSlash + 1);
    }
  } else {
    const firstSlash = cleanSpec.indexOf("/");
    if (firstSlash < 0) {
      pkgName = cleanSpec;
    } else {
      pkgName = cleanSpec.slice(0, firstSlash);
      rest = cleanSpec.slice(firstSlash + 1);
    }
  }

  const pkg = workspaceMap.get(pkgName);
  if (!pkg) return [];
  const subpath = rest ? `./${rest}` : ".";
  const exportTargets = resolvePackageExportPaths(pkg, subpath);
  const resolved = new Set<string>();

  for (const target of exportTargets) {
    if (!target.startsWith(".")) continue;
    const candidate = path.resolve(pkg.absDir, target);
    const hit = resolveLocalCandidate(root, candidate, memo);
    if (hit) resolved.add(hit);
    const distMatch = /^\.\/dist\/(.+)$/.exec(target);
    if (distMatch) {
      const srcCandidate = path.resolve(pkg.absDir, "src", distMatch[1]);
      const srcHit = resolveLocalCandidate(root, srcCandidate, memo);
      if (srcHit) resolved.add(srcHit);
    }
  }

  return [...resolved];
}

function resolveExactWithinRoot(root: string, candidate: string, memo: QaFingerprintMemo): string | undefined {
  if (!isFileMemo(candidate, memo)) return undefined;
  const real = realPathMemo(candidate, memo);
  if (real === null) return undefined;
  const rel = toPosix(path.relative(root, real));
  if (!rel || rel.startsWith("../") || path.isAbsolute(rel)) return undefined;
  if (rel.includes("/node_modules/") || rel.startsWith("node_modules/")) return undefined;
  if (rel.startsWith(".cache/") || rel.startsWith(".spec-cache/")) return undefined;
  return rel;
}

function findEnclosingManifestDir(root: string, absFile: string, manifestFile: string): string | undefined {
  const realRoot = path.resolve(root);
  let dir = path.dirname(absFile);
  for (;;) {
    if (fs.existsSync(path.join(dir, manifestFile))) return dir;
    if (dir === realRoot) return undefined;
    const parent = path.dirname(dir);
    if (parent === dir || !parent.startsWith(realRoot)) return undefined;
    dir = parent;
  }
}

function scriptResolver(root: string, file: string, memo: QaFingerprintMemo) {
  memo.scriptResolvers ??= new Map();
  const resolvers = memo.scriptResolvers;
  const sourceDir = path.dirname(file);
  const cached = resolvers.get(sourceDir);
  if (cached !== undefined) return cached;
  const dir = findEnclosingManifestDir(root, file, "tsconfig.json");
  if (dir && !resolvers.has(dir)) {
    const ts = tsApi();
    const options = ts.getParsedCommandLineOfConfigFile(path.join(dir, "tsconfig.json"), {}, {
      ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {},
    })?.options;
    if (options?.paths || options?.baseUrl) {
      const cache = ts.createModuleResolutionCache(dir, (name) => name, options);
      resolvers.set(dir, (specifier: string, source: string) => {
        const resolved = ts.resolveModuleName(specifier, source, options, ts.sys, cache).resolvedModule;
        if (!resolved || resolved.isExternalLibraryImport) return null;
        return resolveExactWithinRoot(root, resolved.resolvedFileName, memo) ?? null;
      });
    } else resolvers.set(dir, null);
  }
  const resolve = dir ? resolvers.get(dir) ?? null : null;
  resolvers.set(sourceDir, resolve);
  return resolve;
}

function bareImportTargets(root: string, file: string, name: string, memo: QaFingerprintMemo): readonly string[] {
  const imports = memo.workspaceImports ??= new Map<string, readonly string[]>();
  let targets = imports.get(name);
  if (!targets) {
    targets = resolveWorkspaceImport(root, name, getWorkspaceMap(root, memo).map, memo);
    imports.set(name, targets);
  }
  const local = scriptResolver(root, file, memo)?.(name, file);
  return local ? [local, ...targets] : targets;
}

function sameAliases(root: string, file: string, entry: QaCachedFileEntry, memo: QaFingerprintMemo): boolean {
  if (!entry.scriptAliases?.length) return true;
  if (file.endsWith(".py")) return entry.scriptAliases.every(([candidate, target]) =>
    candidate === "" ? JSON.stringify([pytestPaths(root, path.dirname(file), memo), process.env.PYTHONPATH]) === target
      : target === null ? !isFileMemo(path.join(root, candidate), memo)
      : resolveExactWithinRoot(root, path.join(root, candidate), memo) === target);
  return entry.scriptAliases.every(([name, target]) => {
    const resolved = name.startsWith("./") || name.startsWith("../")
      ? resolveLocalImport(root, file, name, memo)
      : JSON.stringify(bareImportTargets(root, file, name, memo));
    return (resolved ?? null) === target;
  });
}

function getCargoPackageName(cargoDir: string, memo: QaFingerprintMemo): string | null {
  memo.cargoPackageNames ??= new Map();
  const cached = memo.cargoPackageNames.get(cargoDir);
  if (cached !== undefined) return cached;
  let result: string | null = null;
  try {
    const text = fs.readFileSync(path.join(cargoDir, "Cargo.toml"), "utf8");
    let inPackage = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      if (line.startsWith("[")) {
        inPackage = /^\[package\]$/i.test(line);
        continue;
      }
      if (!inPackage) continue;
      const m = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (m) {
        result = m[1]!.trim().replaceAll("-", "_");
        break;
      }
    }
  } catch { /* ignore */ }
  memo.cargoPackageNames.set(cargoDir, result);
  return result;
}

function getCargoWorkspaceCrates(root: string, memo: QaFingerprintMemo): Map<string, string> {
  if (memo.cargoWorkspaceCrates) return memo.cargoWorkspaceCrates;
  const crates = new Map<string, string>();
  const seenDirs = new Set<string>();
  const registerCrateDir = (crateDir: string) => {
    const resolved = path.resolve(crateDir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    const cargoPath = path.join(resolved, "Cargo.toml");
    if (!isFileMemo(cargoPath, memo)) return;
    const pkgName = getCargoPackageName(resolved, memo);
    if (pkgName) {
      const srcDir = fs.existsSync(path.join(resolved, "src")) ? path.join(resolved, "src") : resolved;
      crates.set(pkgName, srcDir);
    }
    const genDir = path.join(resolved, "gen");
    if (isFileMemo(path.join(genDir, "Cargo.toml"), memo)) registerCrateDir(genDir);
    try {
      const text = fs.readFileSync(cargoPath, "utf8");
      for (const m of text.matchAll(/\bpath\s*=\s*["']([^"']+)["']/g)) {
        const depDir = path.resolve(resolved, m[1]!);
        const rel = toPosix(path.relative(root, depDir));
        if (rel && !rel.startsWith("../") && !path.isAbsolute(rel) && isFileMemo(path.join(depDir, "Cargo.toml"), memo)) {
          registerCrateDir(depDir);
        }
      }
    } catch { /* ignore unreadable Cargo.toml */ }
  };

  registerCrateDir(root);
  const rootCargo = path.join(root, "Cargo.toml");
  if (isFileMemo(rootCargo, memo)) {
    try {
      const text = fs.readFileSync(rootCargo, "utf8");
      for (const pat of parseTomlStringArray(text, /^\[workspace\]$/i, "members")) {
        if (!pat.includes("*")) {
          registerCrateDir(path.join(root, pat));
        } else {
          for (const found of fs.globSync(pat, { cwd: root })) {
            registerCrateDir(path.join(root, found));
          }
        }
      }
    } catch { /* ignore */ }
  }
  memo.codeDirs ??= discoverCodeDirs(root);
  for (const dirRel of memo.codeDirs) {
    if (dirRel) registerCrateDir(path.join(root, dirRel));
  }

  memo.cargoWorkspaceCrates = crates;
  return crates;
}

function resolveRustModulePath(
  root: string,
  baseDir: string,
  segments: readonly string[],
  memo: QaFingerprintMemo,
  found: Set<string>,
): boolean {
  let matched = false;
  for (let len = segments.length; len >= 1; len--) {
    const sub = segments.slice(0, len);
    const asFile = resolveExactWithinRoot(root, path.join(baseDir, ...sub.slice(0, -1), `${sub[sub.length - 1]}.rs`), memo);
    if (asFile) {
      found.add(asFile);
      matched = true;
      break;
    }
    const asMod = resolveExactWithinRoot(root, path.join(baseDir, ...sub, "mod.rs"), memo);
    if (asMod) {
      found.add(asMod);
      matched = true;
      break;
    }
  }
  return matched;
}

function extractRustImports(
  root: string,
  absFile: string,
  text: string,
  raw: string,
  memo: QaFingerprintMemo,
  found: Set<string>,
): boolean {
  let unresolved = false;
  const dir = path.dirname(absFile);
  const baseName = path.basename(absFile);
  const stem = baseName.replace(/\.rs$/, "");
  const isModEntry = baseName === "lib.rs" || baseName === "main.rs" || baseName === "mod.rs";

  for (const { candidates, explicit } of rustModules(absFile, raw, text)) {
    const hit = candidates.map((candidate) => resolveExactWithinRoot(root, candidate, memo)).find(Boolean);
    if (hit) found.add(hit);
    else if (explicit) unresolved = true;
  }

  const cargoDir = findEnclosingManifestDir(root, absFile, "Cargo.toml");
  const crateSrcDir = cargoDir && fs.existsSync(path.join(cargoDir, "src")) ? path.join(cargoDir, "src") : dir;
  const cratePkgName = cargoDir ? getCargoPackageName(cargoDir, memo) : null;
  const workspaceCrates = getCargoWorkspaceCrates(root, memo);

  for (const { path: [origin, ...segments] } of rustPaths(text, true)) {
    const segs = segments.filter((seg) => seg !== "*");
    if (origin === "super") {
      const superDir = isModEntry ? path.dirname(dir) : dir;
      if (!resolveRustModulePath(root, superDir, segs, memo, found)) {
        resolveRustModulePath(root, path.dirname(dir), segs, memo, found);
      }
    } else if (origin === "self") {
      resolveRustModulePath(root, isModEntry ? dir : path.join(dir, stem), segs, memo, found);
    } else if (origin) {
      const target = origin === "crate" || origin === cratePkgName ? crateSrcDir : workspaceCrates.get(origin);
      if (!target) continue;
      const resolved = resolveRustModulePath(root, target, segs, memo, found);
      if (!resolved || origin !== "crate") {
        const lib = resolveExactWithinRoot(root, path.join(target, "lib.rs"), memo);
        if (lib) found.add(lib);
      }
    }
  }
  return unresolved;
}

type PytestSettings = { paths: string[]; addopts: string };

function pytestSettings(file: string, memo: QaFingerprintMemo): PytestSettings | undefined {
  const cache = memo.pytestSettings ??= new Map();
  if (!cache.has(file)) cache.set(file, parsePytestSettings(path.basename(file), fs.readFileSync(file, "utf8")));
  return cache.get(file);
}

function parsePytestSettings(name: string, text: string): PytestSettings | undefined {
  const words = (value: string) => [...value.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  if (name.endsWith(".toml")) {
    try {
      const toml = parseToml(text);
      const table = name === "pyproject.toml" ? (isRecord(toml.tool) && toml.tool.pytest) : toml.pytest;
      if (!isRecord(table)) return name === "pyproject.toml" ? undefined : { paths: [], addopts: "" };
      const { pythonpath, addopts } = isRecord(table.ini_options) ? table.ini_options : table;
      const paths = Array.isArray(pythonpath) ? pythonpath.map(String) : words(String(pythonpath ?? ""));
      return { paths, addopts: Array.isArray(addopts) ? addopts.join(" ") : String(addopts ?? "") };
    } catch {
      return undefined;
    }
  }
  const section = name === "setup.cfg" ? "[tool:pytest]" : "[pytest]";
  const lines = text.split(/\r?\n/).map((s) => s.replace(/(?:^|\s)[#;].*$/, "").trimEnd());
  const start = lines.findIndex((s) => s.trim() === section);
  const settings: PytestSettings = { paths: [], addopts: "" };
  if (start < 0) return name.endsWith("pytest.ini") ? settings : undefined;
  let collecting = "";
  for (const line of lines.slice(start + 1)) {
    if (!line) continue;
    if (line.trimStart().startsWith("[")) break;
    const key = /^\s*(\w+)\s*[:=]\s*(.*)$/.exec(line);
    if (key || !/^\s/.test(line)) collecting = key?.[1] ?? "";
    const value = key?.[2] ?? line;
    if (collecting === "pythonpath") settings.paths.push(...words(value));
    if (collecting === "addopts") settings.addopts += " " + value;
  }
  return settings;
}

function volatilePytestOptions(value: string): boolean {
  return /(?:^|[\s'"])(?:@|-c|--config-file\b|--(?:lf|last-failed|sw|stepwise)\b|-p(?!\s*no:)|(?:-o|--override-ini)[\s'="]*(?:pythonpath|addopts)\s*=)/.test(value);
}

function pytestPaths(root: string, dir: string, memo: QaFingerprintMemo): readonly string[] {
  memo.pythonPaths ??= new Map();
  const cached = memo.pythonPaths.get(dir);
  if (cached) return cached;
  let paths: readonly string[] | undefined;
  for (const name of PYTEST_CONFIG_FILES) {
    const file = path.join(dir, name);
    if (!resolveExactWithinRoot(root, file, memo)) continue;
    const entries = pytestSettings(file, memo)?.paths;
    if (entries) {
      paths = entries.map((p) => path.resolve(dir, p));
      break;
    }
  }
  paths ??= dir === root || path.dirname(dir) === dir ? [] : pytestPaths(root, path.dirname(dir), memo);
  memo.pythonPaths.set(dir, paths);
  return paths;
}

function resolvePythonModule(base: string, parts: readonly string[], resolve: (candidate: string) => string | undefined) {
  for (let len = parts.length; len > 0; len--) {
    const stem = path.join(base, ...parts.slice(0, len));
    const file = resolve(path.join(stem, "__init__.py")) ?? resolve(stem + ".py");
    if (file) return file;
  }
  return undefined;
}

function extractPythonImports(
  root: string,
  absFile: string,
  text: string,
  memo: QaFingerprintMemo,
  found: Set<string>,
  aliases?: Map<string, string | null>,
): boolean {
  const dir = path.dirname(absFile);
  const pyProjectDir = findEnclosingManifestDir(root, absFile, "pyproject.toml");
  const testFile = /(?:^|\/)tests?\/|(?:^|\/)(?:conftest|test_[^/]+|[^/]+_test)\.py$/.test(toPosix(path.relative(root, absFile)));
  const configured = pytestPaths(root, dir, memo);
  aliases?.set("", JSON.stringify([configured, process.env.PYTHONPATH]));
  const searchBases = [...new Set([
    ...(testFile && !isFileMemo(path.join(dir, "__init__.py"), memo) ? [dir] : []),
    ...configured,
    ...(pyProjectDir ? [pyProjectDir, path.join(pyProjectDir, "src")] : []),
    root,
    path.join(root, "src"),
    ...(process.env.PYTHONPATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.resolve(pyProjectDir ?? root, dir)),
  ])];

  let external = false;
  const resolve = (candidate: string) => {
    const rel = toPosix(path.relative(root, candidate));
    if (rel.startsWith("../") || path.isAbsolute(rel)) {
      external = true;
      return undefined;
    }
    const hit = resolveExactWithinRoot(root, candidate, memo);
    if (!hit && isFileMemo(candidate, memo)) external = true;
    aliases?.set(rel, hit ?? null);
    return hit;
  };
  const lines = text.split("\n");
  const code = scanPythonLines(lines).code;
  const imports: { module: string; member?: string; binding?: string }[] = pythonImports(code);
  const plugins = pytestPlugins(lines, code);
  for (const module of plugins.modules) imports.push({ module });
  for (const { module, member } of imports) {
    const dots = /^\.+/.exec(module)?.[0].length ?? 0;
    const parts = module.split(".").filter(Boolean);
    const bases = dots ? [path.resolve(dir, "../".repeat(dots - 1))] : searchBases;
    for (const base of bases) {
      const hit = resolvePythonModule(base, parts, resolve);
      const child = member && resolvePythonModule(base, [...parts, member], resolve);
      if (hit || child) {
        if (hit) found.add(hit);
        if (child) found.add(child);
        for (let len = 1; len < parts.length; len++) {
          const parent = resolve(path.join(base, ...parts.slice(0, len), "__init__.py"));
          if (parent) found.add(parent);
        }
        break;
      }
    }
  }
  return external || plugins.dynamic || imports.some(({ binding }) => binding === "pytest_plugins");
}

function getSolidityRemappings(projectDir: string, memo: QaFingerprintMemo): readonly [string, string][] {
  memo.solidityRemappings ??= new Map();
  const cached = memo.solidityRemappings.get(projectDir);
  if (cached !== undefined) return cached;

  const entries: [string, string][] = [];
  const addLine = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return;
    const prefix = trimmed.slice(0, eq).trim();
    const target = trimmed.slice(eq + 1).trim();
    if (prefix && target) entries.push([prefix, target]);
  };

  const remapFile = path.join(projectDir, "remappings.txt");
  if (fs.existsSync(remapFile)) {
    try {
      for (const line of fs.readFileSync(remapFile, "utf8").split(/\r?\n/)) addLine(line);
    } catch { /* ignore */ }
  }

  const foundryFile = path.join(projectDir, "foundry.toml");
  if (fs.existsSync(foundryFile)) {
    try {
      const text = fs.readFileSync(foundryFile, "utf8");
      const m = /\bremappings\s*=\s*\[([\s\S]*?)\]/.exec(text);
      if (m) {
        for (const s of m[1]!.matchAll(/["']([^"']+)["']/g)) addLine(s[1]!);
      }
    } catch { /* ignore */ }
  }

  entries.sort((a, b) => b[0].length - a[0].length);
  memo.solidityRemappings.set(projectDir, entries);
  return entries;
}

function extractSolidityImports(
  root: string,
  absFile: string,
  text: string,
  memo: QaFingerprintMemo,
  found: Set<string>,
): void {
  const foundryDir = findEnclosingManifestDir(root, absFile, "foundry.toml") ?? root;
  const remappings = getSolidityRemappings(foundryDir, memo);
  const solImportRe = /^\s*import\s+(?:[^;"']+\s+from\s+)?["']([^"']+)["']\s*;/gm;

  for (const match of text.matchAll(solImportRe)) {
    const spec = match[1]!.trim();
    if (!spec) continue;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const hit = resolveExactWithinRoot(root, path.resolve(path.dirname(absFile), spec), memo);
      if (hit) found.add(hit);
      continue;
    }
    let mapped: string | undefined;
    for (const [prefix, target] of remappings) {
      if (spec.startsWith(prefix)) {
        mapped = path.resolve(foundryDir, target + spec.slice(prefix.length));
        break;
      }
    }
    const candidate = mapped ?? path.resolve(foundryDir, spec);
    const hit = resolveExactWithinRoot(root, candidate, memo);
    if (hit) found.add(hit);
  }
}

function gradleDirs(root: string, absFile: string, memo: QaFingerprintMemo) {
  let moduleDir: string | undefined;
  if (!toRelWithinRoot(root, absFile)) return { moduleDir: root, projectDir: root };
  for (let dir = path.dirname(absFile);; dir = path.dirname(dir)) {
    const has = (name: string) => isFileMemo(path.join(dir, name), memo) || isFileMemo(path.join(dir, name + ".kts"), memo);
    if (!moduleDir && has("build.gradle")) moduleDir = dir;
    if (has("settings.gradle") || dir === root || path.dirname(dir) === dir) return { moduleDir: moduleDir ?? dir, projectDir: dir };
  }
}

function targetSources(root: string, absFile: string, memo: QaFingerprintMemo): readonly string[] {
  const swift = absFile.endsWith(".swift");
  const targetDir = swift
    ? findEnclosingManifestDir(root, absFile, "Package.swift") ?? root
    : gradleDirs(root, absFile, memo).moduleDir;
  const pattern = swift ? "Sources/**/*.swift" : "src/main/{java,kotlin}/**/*.{java,kt}";
  return moduleSources(root, targetDir, pattern, memo);
}

function moduleSources(root: string, targetDir: string, pattern: string, memo: QaFingerprintMemo) {
  memo.targetModuleFiles ??= new Map();
  const key = `${targetDir}\0${pattern}`;
  const cached = memo.targetModuleFiles.get(key);
  if (cached !== undefined) return cached;

  const out: string[] = [];
  for (const entry of fs.globSync(pattern, {
    cwd: targetDir,
    withFileTypes: true,
    exclude: (entry) => entry.name.startsWith(".") || entry.name === "node_modules",
  })) {
    if (!entry.isFile()) continue;
    const hit = resolveExactWithinRoot(root, path.join(entry.parentPath, entry.name), memo);
    if (hit) out.push(hit);
  }
  out.sort();
  memo.targetModuleFiles.set(key, out);
  return out;
}

/** Extract direct local/workspace/module dependencies of a source or test file across all supported languages. */
export function extractDirectImports(
  root: string,
  absFile: string,
  text: string,
  memo?: QaFingerprintMemo,
  aliases?: Map<string, string | null>,
): { files: string[]; hasUnresolvedImport: boolean } {
  const resolvedRoot = memo?.root ?? fs.realpathSync(path.resolve(root));
  const activeMemo = memo ?? createQaFingerprintMemo(undefined, resolvedRoot);
  const found = new Set<string>();
  let hasUnresolvedImport = false;
  const ext = path.extname(absFile).toLowerCase();

  if (ext === ".html" || ext === ".htm") {
    const visit = (node: DefaultTreeAdapterMap["node"]) => {
      if ("attrs" in node) {
        const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
        const url = node.tagName === "script" ? attr("src") :
          node.tagName === "link" && attr("rel")?.toLowerCase().split(/\s+/).includes("stylesheet") ? attr("href") : undefined;
        if (url && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url)) {
          const local = url.split(/[?#]/, 1)[0];
          const asset = local.startsWith("/") ? path.resolve(resolvedRoot, "." + local) : path.resolve(path.dirname(absFile), local);
          const target = resolveExactWithinRoot(resolvedRoot, asset, activeMemo);
          if (target) found.add(target);
          else hasUnresolvedImport = true;
        }
      }
      if ("childNodes" in node) for (const child of node.childNodes) visit(child);
    };
    visit(parse(text));
  } else if (ext === ".rs") {
    const code = rustCodeLines(text).join("\n");
    hasUnresolvedImport = extractRustImports(resolvedRoot, absFile, code, text, activeMemo, found);
    for (const include of rustIncludes(text, code)) {
      const asset = resolveRustInclude(resolvedRoot, absFile, include);
      const target = asset && resolveExactWithinRoot(resolvedRoot, asset, activeMemo);
      if (target) found.add(target);
      if (!target || (include?.source && !target.endsWith(".rs"))) hasUnresolvedImport = true;
    }
  } else if (ext === ".py") {
    hasUnresolvedImport = extractPythonImports(resolvedRoot, absFile, text, activeMemo, found, aliases);
  } else if (ext === ".sol") {
    extractSolidityImports(resolvedRoot, absFile, text, activeMemo, found);
  } else if (TARGET_MODULE_FILE.test(absFile)) {
    const self = toRelWithinRoot(resolvedRoot, absFile);
    for (const file of targetSources(resolvedRoot, absFile, activeMemo)) if (file !== self) found.add(file);
  } else {
    for (const pattern of [FROM_IMPORT_RE, SIDE_EFFECT_IMPORT_RE, CALL_IMPORT_RE]) {
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        const spec = match[2];
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = resolveLocalImport(resolvedRoot, absFile, spec, activeMemo);
          aliases?.set(spec, target ?? null);
          if (target) found.add(target);
          else hasUnresolvedImport = true;
        } else {
          const name = spec.split("?", 1)[0]!;
          const targets = bareImportTargets(resolvedRoot, absFile, name, activeMemo);
          aliases?.set(name, JSON.stringify(targets));
          for (const target of targets) found.add(target);
        }
      }
    }
  }

  return { files: [...found].sort(), hasUnresolvedImport };
}

function directImportsOf(root: string, file: string, memo: QaFingerprintMemo): readonly string[] {
  const cached = memo.directImports.get(file);
  if (cached !== undefined) return cached;
  if (TARGET_MODULE_FILE.test(file)) return targetSources(root, path.join(root, file), memo);
  if (!SCANNABLE_CODE_FILE.test(file)) {
    memo.directImports.set(file, []);
    return [];
  }
  const abs = path.join(root, file);
  if (!isFileMemo(abs, memo)) {
    memo.directImports.set(file, []);
    return [];
  }

  const { sig: workspaceSig } = getWorkspaceMap(root, memo);
  const disk = memo.disk;
  if (disk) {
    const stampInfo = statStampMemo(abs, memo);
    const existing = ownGet(disk.index.files, file);
    if (
      stampInfo
      && existing
      && existing.settled
      && existing.stamp === stampInfo.stamp
      && existing.workspaceSig === workspaceSig
      && existing.directImports !== undefined
      && !existing.hasUnresolvedImport
      && sameAliases(root, abs, existing, memo)
      && existing.directImports.every((target) => isFileMemo(path.join(root, target), memo))
    ) {
      memo.fileDigests.set(abs, existing.sha256);
      memo.directImports.set(file, existing.directImports);
      return existing.directImports;
    }
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    memo.directImports.set(file, []);
    return [];
  }
  const sha256 = createHash("sha256").update(buf).digest("hex");
  memo.fileDigests.set(abs, sha256);

  const text = buf.toString("utf8");
  const aliases = new Map<string, string | null>();
  const imports = extractDirectImports(root, abs, text, memo, aliases);
  const result = imports.files;
  const dynamic = file.endsWith(".rs") && (text.includes("env") || path.basename(file) === "build.rs") ? untrackedRustInput(root, abs) : undefined;
  const hasUnresolvedImport = imports.hasUnresolvedImport || !!dynamic;
  if (hasUnresolvedImport && (file.endsWith(".rs") || file.endsWith(".py"))) {
    const reason = file.endsWith(".py")
      ? "cannot safely track external Python imports or dynamic pytest plugins in " + file + ". Keep imports in the project and declare literal plugin names, or rerun the linked tests"
      : imports.hasUnresolvedImport ? "cannot safely track a Rust include in " + file : dynamic!;
    (memo.unresolvedInput ??= new Map()).set(file, reason);
  }
  memo.directImports.set(file, result);

  if (disk) {
    const stampInfo = statStampMemo(abs, memo);
    if (stampInfo) {
      const existing = ownGet(disk.index.files, file);
      const unchanged =
        existing
        && existing.stamp === stampInfo.stamp
        && existing.settled === stampInfo.settled
        && existing.sha256 === sha256
        && existing.workspaceSig === workspaceSig
        && Boolean(existing.hasUnresolvedImport) === hasUnresolvedImport
        && existing.directImports !== undefined
        && (existing.scriptAliases?.length ?? 0) === aliases.size
        && (existing.scriptAliases ?? []).every(([name, target]) => aliases.get(name) === target)
        && existing.directImports.length === result.length
        && existing.directImports.every((v, idx) => v === result[idx]);
      if (!unchanged) {
        const next: QaCachedFileEntry = {
          ...(existing && existing.stamp === stampInfo.stamp ? existing : {}),
          stamp: stampInfo.stamp,
          settled: stampInfo.settled,
          sha256,
          workspaceSig,
          directImports: result,
          ...(hasUnresolvedImport ? { hasUnresolvedImport: true } : {}),
        };
        if (!hasUnresolvedImport) delete next.hasUnresolvedImport;
        if (aliases.size) next.scriptAliases = [...aliases];
        else delete next.scriptAliases;
        disk.index.files[file] = next;
        disk.dirty = true;
      }
    }
  }

  return result;
}

interface ClosureResult {
  files: readonly string[];
  codeChunk: string;
  pkgIndices: readonly number[];
}

function collectImportClosure(
  root: string,
  seedFiles: readonly string[],
  maxDepth: number,
  memo: QaFingerprintMemo,
): ClosureResult {
  const canonicalSeeds = [...new Set(seedFiles.map((raw) => raw.replaceAll("\\", "/")))].sort();
  const seedKey = `${maxDepth}\0${canonicalSeeds.join("\0")}`;
  const cached = memo.closures.get(seedKey) as ClosureResult | undefined;
  if (cached !== undefined) return cached;

  const epoch = (memo.visitEpoch ?? 0) + 1;
  memo.visitEpoch = epoch;
  const ensureCapacity = (id: number) => {
    let marks = memo.visitMarks;
    if (!marks || marks.length <= id) {
      const nextSize = Math.max(256, (marks?.length ?? 256) * 2, id + 64);
      const grown = new Uint32Array(nextSize);
      if (marks) grown.set(marks);
      memo.visitMarks = marks = grown;
    }
    return marks;
  };

  const queueIds: number[] = [];
  const queueDepths: number[] = [];
  const visitedIds: number[] = [];
  const pkgIdxSet = new Set<number>();

  for (const file of canonicalSeeds) {
    const id = internFileId(root, file, memo);
    const marks = ensureCapacity(id);
    if (marks[id] !== epoch) {
      marks[id] = epoch;
      visitedIds.push(id);
      queueIds.push(id);
      queueDepths.push(0);
      const pkgIdx = memo.idToPkgIdx[id];
      if (pkgIdx >= 0) pkgIdxSet.add(pkgIdx);
    }
  }

  for (let i = 0; i < queueIds.length; i++) {
    const id = queueIds[i];
    const depth = queueDepths[i];
    if (depth >= maxDepth) continue;
    const wholeModule = TARGET_MODULE_FILE.test(memo.idToFile[id]);
    for (const targetId of directImportIdsOf(root, id, memo)) {
      const marks = ensureCapacity(targetId);
      if (marks[targetId] !== epoch) {
        marks[targetId] = epoch;
        visitedIds.push(targetId);
        if (!wholeModule) {
          queueIds.push(targetId);
          queueDepths.push(depth + 1);
        }
        const pkgIdx = memo.idToPkgIdx[targetId];
        if (pkgIdx >= 0) pkgIdxSet.add(pkgIdx);
      }
    }
  }

  visitedIds.sort((a, b) => {
    const fa = memo.idToFile[a];
    const fb = memo.idToFile[b];
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });

  const files = new Array<string>(visitedIds.length);
  const chunks = new Array<string>(visitedIds.length);
  for (let i = 0; i < visitedIds.length; i++) {
    const id = visitedIds[i];
    files[i] = memo.idToFile[id];
    chunks[i] = digestLineForId(root, id, memo);
  }
  const entry: ClosureResult = {
    files,
    codeChunk: chunks.join(""),
    pkgIndices: [...pkgIdxSet],
  };
  memo.closures.set(seedKey, entry);
  return entry;
}

function collectEmulatorFilesWithChunk(
  root: string,
  manifestRelPath: string,
  memo: QaFingerprintMemo,
): { files: readonly string[]; chunk: string } {
  const normalized = manifestRelPath.replaceAll("\\", "/").trim();
  const cached = memo.emulators.get(normalized);
  if (cached !== undefined) return cached;

  const absManifest = path.resolve(root, normalized);
  const manifestRel = path.isAbsolute(normalized) || path.win32.isAbsolute(normalized)
    ? undefined
    : toRelWithinRoot(root, absManifest);
  if (!manifestRel || !isFileMemo(absManifest, memo)) {
    const empty = { files: [] as readonly string[], chunk: "" };
    memo.emulators.set(normalized, empty);
    return empty;
  }
  const realManifest = realPathMemo(absManifest, memo);
  if (!realManifest || !toRelWithinRoot(root, realManifest)) {
    const empty = { files: [] as readonly string[], chunk: "" };
    memo.emulators.set(normalized, empty);
    return empty;
  }

  const files = new Set<string>([manifestRel]);
  try {
    const raw = JSON.parse(fs.readFileSync(absManifest, "utf8")) as unknown;
    const entries = raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries)
      ? (raw as { entries: unknown[] }).entries
      : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const list = (entry as { files?: unknown }).files;
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file !== "string" || !file.trim()) continue;
        const clean = file.replaceAll("\\", "/").trim();
        if (path.isAbsolute(clean) || path.win32.isAbsolute(clean)) continue;
        const absFile = path.resolve(root, clean);
        const relFile = toRelWithinRoot(root, absFile);
        if (!relFile) continue;
        if (isFileMemo(absFile, memo)) {
          const realFile = realPathMemo(absFile, memo);
          if (!realFile || !toRelWithinRoot(root, realFile)) continue;
        }
        files.add(relFile);
      }
    }
  } catch {
    // Still hash the raw manifest bytes even if malformed so fixing it invalidates cache.
  }

  const sorted = [...files].sort();
  let chunk = "";
  for (const file of sorted) {
    chunk += `\0EMULATOR\0${file}\0${fileDigestMemo(root, path.join(root, file), memo)}`;
  }
  const computed = { files: sorted, chunk };
  memo.emulators.set(normalized, computed);
  return computed;
}

function computeSpecSectionHash(
  story: Pick<QaStory, "id" | "spec" | "title" | "prose" | "rules">,
  ownerSpec: Spec | undefined,
  specs: readonly Spec[],
  memo: QaFingerprintMemo,
): string {
  const cached = memo.specSectionHashes.get(story.id);
  if (cached !== undefined) return cached;

  const hash = createHash("sha256");
  hash.update(JSON.stringify(["vibestack-qa-v1", QA_SCHEMA_VERSION, story.id, story.spec, story.title]));
  hash.update("\0PROSE\0");
  hash.update(story.prose.replace(/\r\n/g, "\n").trim());

  const sortedRules = [...story.rules].sort((a, b) => a.key.localeCompare(b.key));
  for (const rule of sortedRules) {
    hash.update("\0RULE\0");
    hash.update(JSON.stringify([rule.key, rule.prose.replace(/\r\n/g, "\n").trim(), rule.code.replace(/\r\n/g, "\n").trim()]));
  }

  if (ownerSpec && sortedRules.length) {
    let ownerRulesByKey = memo.ownerRulesBySpec.get(story.spec);
    if (!ownerRulesByKey) {
      ownerRulesByKey = new Map(ownerSpec.rules.map((r) => [r.key, r]));
      memo.ownerRulesBySpec.set(story.spec, ownerRulesByKey);
    }
    const depMap = new Map<string, string>();
    for (const rule of sortedRules) {
      const canonicalRule = ownerRulesByKey.get(rule.key) ?? rule;
      for (const dep of dependencies(ownerSpec, canonicalRule, specs)) {
        const key = `${dep.spec.file}\0${dep.rule.key}`;
        if (!depMap.has(key)) depMap.set(key, dep.rule.code.replace(/\r\n/g, "\n").trim());
      }
    }
    for (const [depKey, depCode] of [...depMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      hash.update("\0RULE_DEP\0");
      hash.update(JSON.stringify([depKey, depCode]));
    }
  }

  const digest = hash.digest("hex");
  memo.specSectionHashes.set(story.id, digest);
  return digest;
}

function scriptConfigInputs(root: string, files: readonly string[], memo: QaFingerprintMemo): string[] {
  memo.scriptConfigurations ??= new Map();
  const dirs = new Set<string>();
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?|vibex?)$/.test(file)) continue;
    const parts = toPosix(file).split("/");
    while (parts.pop()) {
      const dir = parts.join("/");
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  const inputs = new Set<string>();
  for (const dir of dirs) {
    const cached = memo.scriptConfigurations.get(dir);
    if (cached) {
      for (const file of cached) inputs.add(file);
      continue;
    }
    const found = new Set<string>();
    const include = (absolute: string) => {
      const file = resolveExactWithinRoot(root, absolute, memo);
      if (!file || found.has(file)) return;
      found.add(file);
      const tsconfig = file.endsWith(".json");
      if (!tsconfig && !VITEST_CONFIG_NAMES.includes(path.basename(file))) return;
      const text = fs.readFileSync(absolute, "utf8");
      if (!(tsconfig ? /extends/ : /setupFiles|globalSetup/).test(text) && !text.includes("\\u")) return;
      const ts = tsApi();
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
      const unresolved = () => (memo.unresolvedInput ??= new Map()).set(file,
        "cannot safely track Vitest setup in " + file + ". Use literal paths to setup files in the project or rerun the linked tests");
      const visit = (node: TS.Node): void => {
        if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isGetAccessorDeclaration(node)) {
          const key = ts.isComputedPropertyName(node.name) ? node.name.expression : node.name;
          const name = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
          if (tsconfig ? name === "extends" : name === "globalSetup" || name === "setupFiles") {
            if (!ts.isPropertyAssignment(node)) {
              if (!tsconfig) unresolved();
              return;
            }
            const value = node.initializer;
            for (const item of ts.isArrayLiteralExpression(value) ? value.elements : [value]) {
              if (!ts.isStringLiteralLike(item)) {
                if (!tsconfig) unresolved();
                continue;
              }
              const spec = item.text;
              if (tsconfig) {
                if (spec.startsWith(".")) include(path.resolve(path.dirname(absolute), spec.endsWith(".json") ? spec : spec + ".json"));
                continue;
              }
              const owner = findEnclosingManifestDir(root, absolute, "package.json") ?? root;
              let resolved = false;
              for (const base of new Set([path.dirname(absolute), owner])) {
                const setup = resolveLocalCandidate(root, path.resolve(base, spec), memo);
                if (setup) {
                  found.add(setup);
                  resolved = true;
                }
              }
              if (!resolved) unresolved();
            }
            return;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    };
    for (const name of [...VITEST_CONFIG_NAMES, "tsconfig.json", "tsconfig.base.json"]) include(path.join(root, dir, name));
    const publicDir = path.join(root, dir, "public");
    const responses = fs.lstatSync(publicDir, { throwIfNoEntry: false })?.isDirectory()
      ? filesUnder(publicDir, ".").filter((file) => file.endsWith(".json")).map((file) => `public/${file}`)
      : [];
    for (const name of ["index.html", "tokens.json", "public/_headers", "public/_redirects", ...responses]) {
      const file = resolveExactWithinRoot(root, path.join(root, dir, name), memo);
      if (file) found.add(file);
    }
    memo.scriptConfigurations.set(dir, [...found]);
    for (const file of found) inputs.add(file);
  }
  return [...inputs];
}

function collectStoryConfigAndLock(
  root: string,
  story: QaStory,
  pkgIndices: readonly number[],
  closureFiles: readonly string[],
  memo: QaFingerprintMemo,
): { configFiles: string[]; configChunk: string; lockDigest: string; configIssue?: string } {
  const dirs = new Set<string>([""]);
  if (story.owner) dirs.add(`${story.owner}/`);
  if (!memo.workspaceList) getWorkspaceMap(root, memo);
  const wsList = memo.workspaceList ?? [];
  const workspaceDirs = new Set<string>([root]);
  if (story.owner) workspaceDirs.add(path.join(root, story.owner));

  memo.codeDirs ??= discoverCodeDirs(root);
  for (const file of [...story.srcFiles, ...story.testFiles, ...story.qaFiles, ...story.prototypeFiles, ...story.uiFiles, ...story.supportFiles]) {
    const prefix = longestCodeDirPrefix(file, memo.codeDirs);
    if (prefix) dirs.add(prefix);
    if (/\.(?:kt|java)$/.test(file)) {
      const { projectDir, moduleDir } = gradleDirs(root, path.join(root, file), memo);
      for (const dir of [projectDir, moduleDir]) if (dir !== root) dirs.add(toPosix(path.relative(root, dir)) + "/");
    }
  }

  for (const idx of pkgIndices) {
    const pkg = wsList[idx];
    if (!pkg) continue;
    dirs.add(`${pkg.relDir}/`);
    workspaceDirs.add(pkg.absDir);
  }

  const rust = story.testFiles.some((file) => file.endsWith(".rs"));
  if (rust) {
    for (const file of closureFiles) {
      if (file.endsWith("/Cargo.toml")) dirs.add(path.posix.dirname(file) + "/");
    }
  }
  const python = story.testFiles.some((file) => file.endsWith(".py"));
  const node = story.testFiles.some((file) => /\.(?:[cm]?[jt]sx?|vibex?)$/.test(file));
  const jvm = story.testFiles.some((file) => /\.(?:kt|java)$/.test(file));
  const gradleTests = new Map<string, NonNullable<ReturnType<typeof gradleTarget>>>();
  if (jvm) {
    for (const file of story.testFiles) {
      const target = gradleTarget(root, file);
      if (target) gradleTests.set(target.moduleDir, target);
    }
  }
  const testOwners = new Set<string>();
  const environments = new Map<string, string>();
  if (node) {
    const inputs = memo.workspaceTestFiles ??= new Map();
    for (const file of story.testFiles) {
      if (!/\.(?:[cm]?[jt]sx?|vibex?)$/.test(file)) continue;
      const owner = findEnclosingManifestDir(root, path.join(root, file), "package.json") ?? root;
      if (!inputs.has(owner)) inputs.set(owner, workspaceTestFiles(owner, root));
      const files = inputs.get(owner);
      const env = testEnvDigest(owner, root);
      if (!files || env === undefined) (memo.unresolvedInput ??= new Map()).set(file, "cannot safely track Turbo test inputs for " + file);
      else {
        if (files.length) testOwners.add(owner);
        if (env) environments.set(toPosix(path.relative(root, owner)), env);
      }
    }
  }
  const testEnv = environments.size ? JSON.stringify([...environments].sort(([a], [b]) => a.localeCompare(b))) : "";
  const dirsKey = JSON.stringify([rust, python, node, jvm, [...gradleTests], [...dirs].sort(), [...testOwners].sort(), testEnv]);
  let configInfo = memo.configChunks.get(dirsKey);
  if (!configInfo) {
    const configSet = new Set<string>();
    for (const owner of testOwners) for (const file of memo.workspaceTestFiles?.get(owner) ?? []) configSet.add(file);
    const parts: string[] = [];
    if (node) parts.push("\0NODE\0" + nodeTestEnvironment() + testEnv);
    if (jvm) parts.push("\0GRADLE-v2\0");
    const gradleProjects = new Set<string>();
    let configIssue: string | undefined;
    for (const { dir, moduleDir, task, catalog, unresolvedAlias } of gradleTests.values()) {
      gradleProjects.add(dir);
      gradleProjects.add(moduleDir);
      if (unresolvedAlias) configIssue ??= "cannot resolve Gradle plugin alias in " + (toPosix(path.relative(root, moduleDir)) || ".");
      for (const input of [catalog, path.join(dir, "gradle.properties"), path.join(moduleDir, "gradle.properties")]) {
        if (!isFileMemo(input, memo)) continue;
        const file = resolveExactWithinRoot(root, input, memo);
        if (file) configSet.add(file);
        else configIssue ??= "cannot safely track external Gradle input " + path.basename(input);
      }
      const sets = task.endsWith(":testDebugUnitTest") ? "{test,debug,testDebug}" : "test";
      for (const file of moduleSources(root, moduleDir, `src/${sets}/{java,kotlin}/**/*.{java,kt}`, memo)) configSet.add(file);
    }
    if (python) parts.push("\0PYTEST-v3\0" + targetEnvironment("python"));
    if (rust) {
      parts.push("\0CARGO-v2\0" + targetEnvironment("rust"));
      const settings = new Set([...dirs].flatMap((dir) => rustSettingsFiles(path.join(root, dir), true)));
      for (const file of settings) {
        const rel = toRelWithinRoot(root, file);
        if (rel) configSet.add(rel);
        else {
          configIssue ??= untrackedRustInput(root, file);
          parts.push(`\0RUST\0${path.basename(file)}\0${fileDigestIfExists(file)}`);
        }
      }
    }
    for (const dir of dirs) {
      for (const name of STORY_CONFIG_FILES) {
        const rel = `${dir}${name}`;
        if (isFileMemo(path.join(root, rel), memo)) configSet.add(rel);
      }
    }
    const configFiles = [...configSet].sort();
    for (const file of configFiles) {
      if (rust) configIssue ??= untrackedRustInput(root, path.join(root, file));
      if (gradleProjects.size && /(?:^|\/)build\.gradle(?:\.kts)?$/.test(file) && gradleProjects.has(path.dirname(path.join(root, file)))) {
        const { code } = jvmSource(fs.readFileSync(path.join(root, file), "utf8"));
        if (/\b(?:sourceSets|srcDirs?|setSrcDirs)\b/.test(code)) configIssue ??= "cannot safely track custom source sets in " + file;
      }
      parts.push(`\0CONFIG\0${file}\0${fileDigestMemo(root, path.join(root, file), memo)}`);
    }
    const configChunk = parts.join("");
    configInfo = { configFiles, configChunk, configIssue };
    memo.configChunks.set(dirsKey, configInfo);
  }

  if (memo.lockFile === undefined) {
    memo.lockFile = packageManager(root).lock ?? null;
  }
  let lockDigest = "";
  if (memo.lockFile) {
    const sortedDirs = [...workspaceDirs].sort();
    const key = sortedDirs.join("\0");
    const cached = memo.lockSlices.get(key);
    if (cached !== undefined) {
      lockDigest = cached;
    } else {
      try {
        lockDigest = lockSliceDigest(memo.lockFile, sortedDirs);
      } catch {
        lockDigest = fileDigestMemo(root, memo.lockFile, memo);
      }
      memo.lockSlices.set(key, lockDigest);
    }
  }

  const polyglotLockFiles: string[] = [];
  for (const dir of [...dirs].sort()) {
    for (const name of POLYGLOT_LOCK_FILES) {
      const rel = `${dir}${name}`;
      if (isFileMemo(path.join(root, rel), memo)) polyglotLockFiles.push(rel);
    }
  }
  if (polyglotLockFiles.length > 0) {
    const lockHash = createHash("sha256");
    if (lockDigest) lockHash.update(`node:${lockDigest}\0`);
    for (const rel of polyglotLockFiles.sort()) {
      lockHash.update(`poly:${rel}\0${fileDigestMemo(root, path.join(root, rel), memo)}\0`);
    }
    lockDigest = lockHash.digest("hex");
  }

  return {
    configFiles: polyglotLockFiles.length > 0
      ? [...new Set([...configInfo.configFiles, ...polyglotLockFiles])].sort()
      : configInfo.configFiles,
    configChunk: configInfo.configChunk,
    configIssue: configInfo.configIssue,
    lockDigest,
  };
}

/**
 * Compute a content-addressed SHA-256 fingerprint for a single story over:
 * - QA schema version,
 * - Story prose, rules under the story, rule dependencies in shared domain/imported specs, and imported spec files,
 * - Citing `src/`, `test/`, and `qa/` files plus their local & workspace imports,
 * - Owning `package.json`, `tsconfig.json`, `vitest.config.*`, and lockfile slice digest,
 * - `emulators/manifest.json` and its referenced emulator files (if present).
 */
export function computeStoryFingerprint(
  root: string,
  story: QaStory,
  options: StoryFingerprintOptions = {},
): StoryFingerprintResult {
  const resolvedRoot = options.memo?.root ?? fs.realpathSync(path.resolve(root));
  const maxDepth = options.maxImportDepth ?? Number.MAX_SAFE_INTEGER;
  const manifestPath = options.emulatorManifest ?? DEFAULT_EMULATOR_MANIFEST;
  const precomputedSpecHash = options.memo?.specSectionHashes.get(story.id);
  const specs = precomputedSpecHash !== undefined
    ? (options.specs ?? options.memo?.specs ?? [])
    : (options.specs ?? options.memo?.specs ?? (specFiles(resolvedRoot).length ? readSpecs(resolvedRoot) : []));
  const memo = options.memo ?? createQaFingerprintMemo(specs, resolvedRoot);
  if (precomputedSpecHash === undefined && memo.specsByFile.size === 0 && specs.length > 0) {
    for (const spec of specs) memo.specsByFile.set(spec.file, spec);
  }

  const ownerSpec = memo.specsByFile.get(story.spec);
  const specSectionHash = precomputedSpecHash ?? computeSpecSectionHash(story, ownerSpec, specs, memo);
  const emulatorData = collectEmulatorFilesWithChunk(resolvedRoot, manifestPath, memo);
  const seedFiles = [...story.srcFiles, ...story.testFiles, ...story.qaFiles, ...story.prototypeFiles, ...story.uiFiles, ...story.supportFiles, ...story.driverFiles, ...story.traceFiles];
  seedFiles.push(...scriptConfigInputs(resolvedRoot, seedFiles, memo));
  let pytestIssue: string | undefined;
  for (const file of story.testFiles) {
    if (file.endsWith(".rs")) {
      const module = rustTestModule(path.join(resolvedRoot, file));
      if (module) for (const entry of module.entries) seedFiles.push(toPosix(path.relative(resolvedRoot, entry)));
    }
    if (!file.endsWith(".py")) continue;
    if (process.env.PYTEST_PLUGINS || volatilePytestOptions(process.env.PYTEST_ADDOPTS ?? "")) {
      pytestIssue = "cannot safely track pytest options from PYTEST_ADDOPTS or PYTEST_PLUGINS. Rerun the linked tests";
    }
    const parts = file.split("/");
    while (parts.pop()) {
      for (const config of [...PYTEST_CONFIG_FILES, "__init__.py", "conftest.py"]) {
        const rel = [...parts, config].join("/");
        const abs = path.join(resolvedRoot, rel);
        if (!isFileMemo(abs, memo)) continue;
        if (!resolveExactWithinRoot(resolvedRoot, abs, memo)) {
          pytestIssue ??= "cannot safely track external pytest input " + rel + ". Rerun the linked tests";
          continue;
        }
        seedFiles.push(rel);
        if (!pytestIssue && PYTEST_CONFIG_FILES.has(config) && volatilePytestOptions(pytestSettings(abs, memo)?.addopts ?? "")) {
          pytestIssue = "cannot safely track pytest addopts in " + rel + ". Rerun the linked tests";
        }
      }
    }
  }
  const canonicalSeeds = [...new Set(seedFiles.map((raw) => raw.replaceAll("\\", "/")))].sort();
  const seedKey = JSON.stringify([canonicalSeeds, story.journeyFiles]);

  const importedSpecParts: string[] = [];
  for (const importedSpec of story.importedSpecs) {
    const abs = located(resolvedRoot, importedSpec);
    importedSpecParts.push(`\0IMPORT_SPEC\0${importedSpec}\0${fileDigestMemo(resolvedRoot, abs, memo)}`);
  }
  const importedSpecsChunk = importedSpecParts.join("");

  const buildTrackedFiles = (
    closureFiles: readonly string[],
    configFiles: readonly string[],
    emulatorFiles: readonly string[],
  ): string[] => {
    const extras: string[] = [story.spec];
    for (const f of story.importedSpecs) if (!f.startsWith("std/")) extras.push(f);
    for (const f of configFiles) extras.push(f);
    for (const f of emulatorFiles) extras.push(f);
    if (closureFiles.length === 0) return [...new Set(extras)].sort();
    extras.sort();
    // Deduplicate sorted extras and merge with already-sorted closureFiles in O(N + M).
    const out: string[] = [];
    let i = 0;
    let j = 0;
    let last = "";
    const pushUnique = (val: string) => {
      if (val !== last) {
        out.push(val);
        last = val;
      }
    };
    while (i < closureFiles.length && j < extras.length) {
      const a = closureFiles[i];
      const b = extras[j];
      if (a < b) { pushUnique(a); i++; }
      else if (b < a) { pushUnique(b); j++; }
      else { pushUnique(a); i++; j++; }
    }
    while (i < closureFiles.length) { pushUnique(closureFiles[i++]); }
    while (j < extras.length) { pushUnique(extras[j++]); }
    return out;
  };

  const closure = collectImportClosure(resolvedRoot, canonicalSeeds, maxDepth, memo);
  const { configFiles, configChunk, lockDigest, configIssue } = collectStoryConfigAndLock(
    resolvedRoot,
    story,
    closure.pkgIndices,
    closure.files,
    memo,
  );

  const hash = createHash("sha256");
  hash.update("vibestack-qa-fp-v7\0");
  hash.update(specSectionHash);
  hash.update(seedKey);
  if (importedSpecsChunk) hash.update(importedSpecsChunk);
  if (closure.codeChunk) hash.update(closure.codeChunk);
  if (configChunk) hash.update(configChunk);
  if (lockDigest) hash.update(`\0LOCK\0${lockDigest}`);
  if (emulatorData.chunk) hash.update(emulatorData.chunk);

  const fingerprint = hash.digest("hex");
  const closureFiles = [...closure.files];
  const emulatorFiles = [...emulatorData.files];
  const trackedFiles = buildTrackedFiles(closureFiles, configFiles, emulatorFiles);
  const unresolved = memo.unresolvedInput && closureFiles.find((file) => memo.unresolvedInput!.has(file));
  const unresolvedInput = unresolved ? memo.unresolvedInput!.get(unresolved) : configIssue ?? pytestIssue;

  return {
    fingerprint,
    closureFiles,
    emulatorFiles,
    trackedFiles,
    ...(unresolvedInput ? { unresolvedInput } : {}),
  };
}

function collectSpecConfigStamps(root: string, specDir: string, memo: QaFingerprintMemo): Record<string, string> {
  const out: Record<string, string> = {};
  const recordStamp = (rel: string) => {
    const info = statStampMemo(path.join(root, rel), memo);
    out[rel] = info?.settled ? info.stamp : info ? `unsettled:${info.stamp}` : "";
  };
  recordStamp("package.json");
  recordStamp("vibestack.json");
  for (const ownerDir of Object.values(loadConfig(root).spec.owners)) {
    for (const manifestName of OWNER_MANIFEST_FILES) {
      recordStamp(`${ownerDir}/${manifestName}`);
    }
    out[`${ownerDir}/${specDir}`] = fs.existsSync(path.join(root, ownerDir, specDir)) ? "1" : "0";
  }
  const specRoot = path.join(root, specDir);
  if (fs.existsSync(specRoot)) {
    try {
      for (const entry of fs.readdirSync(specRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const base of [`apps/${entry.name}`, `packages/${entry.name}`]) {
          recordStamp(`${base}/package.json`);
          out[`${base}/${specDir}`] = fs.existsSync(path.join(root, base, specDir)) ? "1" : "0";
        }
      }
    } catch { /* ignore */ }
  }
  return out;
}

function loadSpecStoriesCached(
  root: string,
  memo: QaFingerprintMemo,
): { baseStories: QaStorySpecBase[]; specs?: readonly Spec[] } {
  const specDir = loadConfig(root).spec.dir;
  const projectSpecs = specFiles(root).sort();
  if (!projectSpecs.length) return { baseStories: [], specs: [] };

  const configStamps = collectSpecConfigStamps(root, specDir, memo);
  const disk = memo.disk;
  const cached = disk?.index.specIndex;

  if (cached && cached.specDir === specDir && cached.stories.every((story) => Array.isArray(story.citationHeadings))) {
    const configKeys = Object.keys(configStamps).sort();
    const cachedConfigKeys = Object.keys(cached.configStamps).sort();
    const configMatch =
      configKeys.length === cachedConfigKeys.length
      && configKeys.every((k, idx) =>
        k === cachedConfigKeys[idx]
        && !configStamps[k].startsWith("unsettled:")
        && configStamps[k] === cached.configStamps[k]);

    const cachedProjectSpecs = Object.keys(cached.specStamps).filter((f) => !isStd(f)).sort();
    const specListMatch =
      projectSpecs.length === cachedProjectSpecs.length
      && projectSpecs.every((f, idx) => f === cachedProjectSpecs[idx]);

    if (configMatch && specListMatch) {
      let allStampsValid = true;
      for (const [specFile, expectedStamp] of Object.entries(cached.specStamps)) {
        const info = statStampMemo(located(root, specFile), memo);
        if (!info || !info.settled || info.stamp !== expectedStamp) {
          allStampsValid = false;
          break;
        }
      }
      if (allStampsValid) {
        const baseStories: QaStorySpecBase[] = [];
        for (const item of cached.stories) {
          memo.specSectionHashes.set(item.id, item.specSectionHash);
          const { specSectionHash: _hash, ...base } = item;
          baseStories.push(base);
        }
        return { baseStories };
      }
    }
  }

  const specs = readSpecs(root);
  for (const spec of specs) memo.specsByFile.set(spec.file, spec);
  const baseStories = extractStoriesFromSpecs(root, specs);
  const cachedStories: QaCachedSpecStory[] = baseStories.map((story) => ({
    ...story,
    specSectionHash: computeSpecSectionHash(story, memo.specsByFile.get(story.spec), specs, memo),
  }));

  if (disk) {
    const specStamps: Record<string, string> = {};
    for (const spec of specs) {
      const info = statStampMemo(located(root, spec.file), memo);
      specStamps[spec.file] = info?.settled ? info.stamp : info ? `unsettled:${info.stamp}` : "";
    }
    if (Object.keys(specStamps).length > 0) {
      disk.index.specIndex = {
        specDir,
        configStamps,
        specStamps,
        stories: cachedStories,
      };
      disk.dirty = true;
    }
  }

  return { baseStories, specs };
}

function scanCitationsCached(root: string, dirs: readonly string[], memo: QaFingerprintMemo): Citation[] {
  const specDir = loadConfig(root).spec.dir;
  const citationsSpecDir = "links-v5:" + specDir;
  const disk = memo.disk;
  const rows: Citation[] = [];

  for (const dir of dirs) {
    const absDir = path.join(root, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const file of packageCode(absDir)) {
      const rel = `${dir}${file}`;
      const abs = path.join(absDir, file);
      const stampInfo = statStampMemo(abs, memo);
      if (!stampInfo) continue;

      const existing = disk ? ownGet(disk.index.files, rel) : undefined;
      if (
        existing
        && existing.settled
        && existing.stamp === stampInfo.stamp
        && existing.citationsSpecDir === citationsSpecDir
        && existing.citations !== undefined
      ) {
        memo.fileDigests.set(abs, existing.sha256);
        for (const item of existing.citations) rows.push(item);
        continue;
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(abs);
      } catch {
        continue;
      }
      const sha256 = createHash("sha256").update(buf).digest("hex");
      memo.fileDigests.set(abs, sha256);
      const items = fileCitations(rel, buf.toString("utf8"), specDir);
      for (const item of items) rows.push(item);

      if (disk) {
        const next: QaCachedFileEntry = {
          ...(existing && existing.stamp === stampInfo.stamp ? existing : {}),
          stamp: stampInfo.stamp,
          settled: stampInfo.settled,
          sha256,
          citationsSpecDir,
          citations: items,
        };
        disk.index.files[rel] = next;
        disk.dirty = true;
      }
    }
  }

  return rows;
}

function receiptsPath(root: string): string {
  return path.join(path.resolve(root), QA_RECEIPTS_FILE);
}

const RECEIPTS_LOCK_TIMEOUT_MS = 5_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function withReceiptsLock<T>(root: string, fn: () => T): T {
  const dir = path.dirname(receiptsPath(root));
  const lockFile = path.join(dir, "receipts.lock");
  const deadline = performance.now() + RECEIPTS_LOCK_TIMEOUT_MS;
  let delay = 10;
  for (;;) {
    fs.mkdirSync(dir, { recursive: true });
    let held: ReturnType<typeof tryLock> | undefined;
    try {
      held = tryLock(lockFile);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (typeof held === "function") {
      try {
        return fn();
      } finally {
        held();
      }
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`QA receipts are busy (${lockFile}). Retry after the other QA process finishes.`);
    Atomics.wait(LOCK_SLEEP_BUF, 0, 0, Math.min(remaining, delay));
    delay = Math.min(200, delay * 2);
  }
}

function emptyStore(defaultBranch: string): QaReceiptStore {
  return {
    version: QA_SCHEMA_VERSION,
    defaultBranch,
    branches: nullProtoRecord<Record<string, QaReceipt>>(),
  };
}

/** Read `.cache/qa/receipts.json`, returning an empty versioned store if absent or invalid. */
export function readQaReceipts(root: string): QaReceiptStore {
  const raw = receiptData(root);
  const store = emptyStore(raw.defaultBranch);
  for (const [branch, entries] of Object.entries(raw.branches)) {
    if (!entries) continue;
    const valid = nullProtoRecord<QaReceipt>();
    for (const [id, value] of Object.entries(entries)) {
      if (validReceipt(value, branch, id)) valid[id] = value;
    }
    store.branches[branch] = valid;
  }
  return store;
}

function validReceipt(value: unknown, branch: string, id: string): value is QaReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Partial<QaReceipt>;
  return r.branch === branch && r.storyId === id && (r.status === "pass" || r.status === "fail")
    && typeof r.recordedAt === "string" && Number.isFinite(Date.parse(r.recordedAt))
    && typeof r.fingerprint === "string" && !!r.fingerprint.trim()
    && (r.manual === undefined || typeof r.manual === "boolean")
    && (r.testFiles === undefined || Array.isArray(r.testFiles) && r.testFiles.every((f) => typeof f === "string"))
    && (r.durationMs === undefined || Number.isFinite(r.durationMs) && r.durationMs >= 0)
    && (r.evidenceDir === undefined || typeof r.evidenceDir === "string")
    && (r.note === undefined || typeof r.note === "string");
}

function receiptData(root: string): Omit<QaReceiptStore, "branches"> & { branches: Record<string, Record<string, unknown> | null> } {
  const defaultBranch = getDefaultBranch(root);
  const file = receiptsPath(root);
  if (!fs.existsSync(file)) return emptyStore(defaultBranch);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<QaReceiptStore> | null;
    if (parsed?.version !== QA_SCHEMA_VERSION || !parsed.branches || typeof parsed.branches !== "object" || Array.isArray(parsed.branches)) {
      return emptyStore(defaultBranch);
    }
    const branches = nullProtoRecord<Record<string, unknown> | null>();
    for (const [name, entries] of Object.entries(parsed.branches)) {
      branches[name] = entries && typeof entries === "object" && !Array.isArray(entries) ? toNullProtoRecord(entries) : null;
    }
    return { version: QA_SCHEMA_VERSION, defaultBranch, branches };
  } catch {
    return emptyStore(defaultBranch);
  }
}

export function qaEvidence(root: string, branch = getCurrentBranch(root)) {
  const { branches, defaultBranch } = receiptData(root);
  const exact = ownGet(branches, branch);
  function assess(story: QaStory, fingerprint: string, changed: string[] = [], unresolvedInput?: string): Pick<QaPlanEntry, "status" | "reason" | "receipt"> {
    const source = exact === null || exact && Object.hasOwn(exact, story.id) ? branch : defaultBranch;
    const entries = ownGet(branches, source);
    const value = entries === null ? null : ownGet(entries, story.id);
    const receipt = validReceipt(value, source, story.id) ? value : undefined;
    if (story.coverage === "uncovered") {
      return { receipt, status: "uncovered", reason: "no active test linked to this story. Exercise the shell and cite the story or a rule in the test" };
    }
    if (!receipt) return { status: "new", reason: value !== undefined ? "invalid QA receipt. Rerun the linked tests" : "no cached QA receipt yet" };
    if (receipt.status === "fail") return { receipt, status: "failed", reason: "last receipt failed on " + receipt.branch };
    if (receipt.manual) return { receipt, status: "stale", reason: "manual QA recorded. Run the linked tests to earn an automated receipt" };
    if (unresolvedInput) return { receipt, status: "stale", reason: unresolvedInput };
    if (receipt.testFiles && (receipt.testFiles.length !== story.testFiles.length || receipt.testFiles.some((f, i) => f !== story.testFiles[i]))) {
      return { receipt, status: "stale", reason: "recorded tests differ from the tests linked to the story" };
    }
    if (receipt.fingerprint !== fingerprint) {
      return { receipt, status: "stale", reason: changed.length
        ? "fingerprint changed (" + changed.slice(0, 3).join(", ") + ")"
        : "story, code, or emulator fingerprint changed" };
    }
    return { receipt, status: "cached", reason: "fingerprint matches cached passing receipt" + (receipt.branch === branch ? "" : " on " + receipt.branch) };
  }
  return { assess, defaultBranch };
}

/** Batch-record one or more story QA pass/fail receipts with a single read + single atomic write. */
export function recordQaReceipts(root: string, inputs: readonly RecordQaReceiptInput[]): QaReceipt[] {
  if (inputs.length === 0) return [];
  const resolvedRoot = path.resolve(root);
  const defaultCurrentBranch = inputs.some((item) => !item.branch?.trim())
    ? getCurrentBranch(resolvedRoot)
    : "";

  return withReceiptsLock(resolvedRoot, () => {
    const store = receiptData(resolvedRoot);
    const recordedAt = new Date().toISOString();
    const receipts: QaReceipt[] = [];

    for (const input of inputs) {
      const branch = input.branch?.trim() || defaultCurrentBranch;
      const receipt: QaReceipt = {
        storyId: input.storyId,
        fingerprint: input.fingerprint,
        status: input.status,
        recordedAt,
        branch,
        ...(input.manual ? { manual: true } : {}),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(input.testFiles?.length ? { testFiles: [...new Set(input.testFiles)].sort() } : {}),
        ...(input.evidenceDir ? { evidenceDir: input.evidenceDir } : {}),
        ...(input.note ? { note: input.note } : {}),
      };
      let branchEntries = ownGet(store.branches, branch);
      if (!branchEntries) {
        branchEntries = nullProtoRecord<QaReceipt>();
        store.branches[branch] = branchEntries;
      }
      branchEntries[input.storyId] = receipt;
      receipts.push(receipt);
    }

    writeWhole(receiptsPath(resolvedRoot), `${JSON.stringify(store, null, 2)}\n`);
    return receipts;
  });
}

/** Record a single story's QA pass/fail receipt in `.cache/qa/receipts.json`. */
export function recordQaReceipt(root: string, input: RecordQaReceiptInput): QaReceipt {
  return recordQaReceipts(root, [input])[0];
}

/** Remove `.cache/qa/` (receipts, disk index, and evidence bundles). */
export function clearQaCache(root: string): { removed: boolean; path: string } {
  const cacheDir = path.join(path.resolve(root), QA_CACHE_DIR);
  if (!fs.existsSync(cacheDir)) return { removed: false, path: cacheDir };
  const retired = `${cacheDir}.${randomUUID()}`;
  withReceiptsLock(root, () => fs.renameSync(cacheDir, retired));
  fs.rmSync(retired, { recursive: true, force: true });
  return { removed: true, path: cacheDir };
}

/**
 * Plan which stories are cached, stale, failed, new, or uncovered, and select
 * the minimal set of stories & test files to run.
 */
export function planQa(root: string, options: QaPlanOptions = {}): QaPlan {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const branch = options.branch?.trim() || getCurrentBranch(resolvedRoot);
  const { assess, defaultBranch } = qaEvidence(resolvedRoot, branch);

  const memo = createQaFingerprintMemo(undefined, resolvedRoot);
  memo.disk = readDiskIndex(resolvedRoot);

  const { baseStories, specs } = loadSpecStoriesCached(resolvedRoot, memo);
  const dirs = discoverCodeDirs(resolvedRoot);
  memo.codeDirs = dirs;
  const citationRows = baseStories.length ? scanCitationsCached(resolvedRoot, dirs, memo) : [];
  const allStories = attachCitationsToStories(baseStories, citationRows, dirs, resolvedRoot);

  const matchedIds = options.story?.trim()
    ? new Set(findStories(allStories, options.story).map((s) => s.id))
    : undefined;

  const modeAll = Boolean(options.all);
  const changedOnly = options.changed ?? (!modeAll && !matchedIds);

  const explicitBase = options.base?.trim() || undefined;
  const ciBase = !explicitBase && changedOnly && process.env.GITHUB_BASE_REF?.trim()
    ? `origin/${process.env.GITHUB_BASE_REF.trim()}`
    : undefined;
  const { files: changedFiles, warning: baseWarning } = collectChangedFiles(
    resolvedRoot,
    explicitBase ?? ciBase,
    { autoDetected: !explicitBase && Boolean(ciBase) },
  );
  const warnings = baseWarning ? [baseWarning] : [];
  const changedSet = new Set(changedFiles);

  const needAllTracked = changedFiles.length > 0;
  const allTrackedFiles = new Set<string>();
  const entries: QaPlanEntry[] = [];

  for (const story of allStories) {
    if (matchedIds && !matchedIds.has(story.id) && !needAllTracked) continue;

    const fp = computeStoryFingerprint(resolvedRoot, story, {
      maxImportDepth: options.maxImportDepth,
      emulatorManifest: options.emulatorManifest,
      specs,
      memo,
    });
    if (needAllTracked) {
      for (const file of fp.trackedFiles) allTrackedFiles.add(file);
    }

    if (matchedIds && !matchedIds.has(story.id)) continue;

    const touchedChangedFiles = fp.trackedFiles.filter((file) => changedSet.has(file));
    const { receipt, status, reason } = assess(story, fp.fingerprint, touchedChangedFiles, fp.unresolvedInput);

    const selected = changedOnly
      ? (status === "uncovered" && story.testFiles.length > 0) || (Boolean(options.noCache) && status === "cached" && touchedChangedFiles.length > 0)
        || status === "stale"
        || status === "failed"
        || status === "new"
      : Boolean(options.noCache) || status !== "cached";

    entries.push({
      story,
      status,
      selected,
      fingerprint: fp.fingerprint,
      closureFiles: fp.closureFiles,
      emulatorFiles: fp.emulatorFiles,
      trackedFiles: fp.trackedFiles,
      changedFiles: touchedChangedFiles,
      ...(receipt ? { receipt } : {}),
      reason,
    });
  }

  if (memo.disk) {
    writeDiskIndex(resolvedRoot, memo.disk);
  }

  const unmappedChangedFiles = changedFiles.filter(
    (file) => !allTrackedFiles.has(file) && !IGNORED_UNMAPPED.test(file),
  );

  const selectedStories = entries.filter((entry) => entry.selected);
  const selectedTestFiles = [...new Set(selectedStories.flatMap((entry) => entry.story.testFiles))].sort();

  const summary = {
    total: entries.length,
    cached: entries.filter((e) => e.status === "cached").length,
    stale: entries.filter((e) => e.status === "stale").length,
    failed: entries.filter((e) => e.status === "failed").length,
    new: entries.filter((e) => e.status === "new").length,
    uncovered: entries.filter((e) => e.status === "uncovered").length,
    selected: selectedStories.length,
  };

  return {
    root: resolvedRoot,
    branch,
    defaultBranch,
    changedFiles,
    unmappedChangedFiles,
    warnings,
    stories: entries,
    selectedStories,
    selectedTestFiles,
    summary,
  };
}
