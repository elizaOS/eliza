import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, OWNER_MANIFEST_FILES } from "../config.ts";
import { DEFAULT_MANIFEST_PATH } from "../emulate/registry.ts";
import { stampsMatchRestored } from "../installed.ts";
import { isStd, located, readSpecs, specFiles, type Spec } from "../parse.ts";
import { dependencies } from "../review.ts";
import { formatStamp, writeWhole } from "../run.ts";
import {
  fileCitations,
  fileDigestIfExists,
  findGitTopLevel,
  lockSliceDigest,
  manifest,
  packageCode,
  packageManager,
  parseTomlStringArray,
  UNREAD,
  workspacePackages,
  type Citation,
} from "../util.ts";
import {
  attachCitationsToStories,
  discoverCodeDirs,
  extractStoriesFromSpecs,
  findStories,
  readPnpmWorkspaceDirs,
  longestCodeDirPrefix,
  type QaStory,
  type QaStorySpecBase,
} from "./stories.ts";

export const QA_SCHEMA_VERSION = 1 as const;
export const QA_INDEX_VERSION = 2 as const;
export const QA_CACHE_DIR = ".cache/qa";
export const QA_RECEIPTS_FILE = ".cache/qa/receipts.json";
export const QA_INDEX_FILE = ".cache/qa/index.json";
export const DEFAULT_EMULATOR_MANIFEST = DEFAULT_MANIFEST_PATH;

export type QaReceiptStatus = "pass" | "fail";
export type QaStoryPlanStatus = "cached" | "stale" | "failed" | "new" | "uncovered";

export interface QaReceipt {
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
  hasUnresolvedImport?: boolean;
}

interface QaCachedStoryFp {
  specSectionHash: string;
  seedKey: string;
  maxDepth: number;
  manifestPath: string;
  workspaceSig: string;
  configChunkHash: string;
  lockDigest: string;
  emulatorChunkHash: string;
  importedSpecsHash: string;
  fingerprint: string;
  closureIds: number[];
  pkgIndices: number[];
}

interface QaDiskIndex {
  version: typeof QA_INDEX_VERSION;
  specIndex?: QaSpecIndexCache;
  files: Record<string, QaCachedFileEntry>;
  fileTable?: string[];
  storyCache?: Record<string, QaCachedStoryFp>;
}

interface QaDiskIndexState {
  readonly index: QaDiskIndex;
  readonly fileTableIndex: Map<string, number>;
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
  readonly closures: Map<string, { files: readonly string[]; codeChunk: string }>;
  readonly fileDigests: Map<string, string>;
  readonly emulators: Map<string, {
    files: readonly string[];
    chunk: string;
  }>;
  readonly lockSlices: Map<string, string>;
  readonly cleanSettledFiles: Map<string, boolean>;
  readonly configChunks: Map<string, { configFiles: string[]; configChunk: string; configChunkHash: string }>;
  readonly fileIds: Map<string, number>;
  readonly idToFile: string[];
  readonly idToDigestLine: (string | undefined)[];
  readonly idToDirectIds: (readonly number[] | undefined)[];
  readonly idToPkgIdx: number[];
  workspaceList?: WorkspacePkgInfo[];
  workspaceMap?: Map<string, WorkspacePkgInfo>;
  workspaceSig?: string;
  codeDirs?: readonly string[];
  solidityRemappings?: Map<string, readonly [string, string][]>;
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
    cleanSettledFiles: new Map(),
    configChunks: new Map(),
    fileIds: new Map(),
    idToFile: [],
    idToDigestLine: [],
    idToDirectIds: [],
    idToPkgIdx: [],
  };
}

export interface StoryFingerprintOptions {
  /** Maximum local/workspace import hops from citing files (default: 4). */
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
const SCANNABLE_CODE_FILE = /\.(?:[cm]?[jt]sx?|vibex?|rs|py|sol|swift|kt)$/;
const IGNORED_UNMAPPED = /^(?:\.cache\/|\.spec-cache\/|\.studio\/|gen\/|spec\/lock\.json$|pnpm-lock\.yaml$|package-lock\.json$|yarn\.lock$|Cargo\.lock$|uv\.lock$|Package\.resolved$|gradle\.lockfile$|\.gitignore$)/;
const STORY_CONFIG_FILES = [
  "package.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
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
const EXPORT_CONDITIONS = ["import", "module", "development", "node", "default", "require", "types"] as const;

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
    return fs.statSync(filePath).isFile();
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
  const empty: QaDiskIndex = { version: QA_INDEX_VERSION, files: nullProtoRecord<QaCachedFileEntry>(), fileTable: [] };
  const file = indexPath(root);
  if (!isFile(file)) return { index: empty, fileTableIndex: new Map(), nowNs, dirty: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as { version?: unknown }).version !== QA_INDEX_VERSION
      || typeof (parsed as { files?: unknown }).files !== "object"
      || (parsed as { files?: unknown }).files === null
    ) {
      return { index: empty, fileTableIndex: new Map(), nowNs, dirty: false };
    }
    const raw = parsed as QaDiskIndex;
    const index: QaDiskIndex = {
      version: QA_INDEX_VERSION,
      files: toNullProtoRecord(raw.files),
      fileTable: Array.isArray(raw.fileTable) ? raw.fileTable : [],
      ...(raw.storyCache && typeof raw.storyCache === "object"
        ? { storyCache: toNullProtoRecord(raw.storyCache) }
        : {}),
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
    const fileTableIndex = new Map<string, number>();
    for (let i = 0; i < index.fileTable!.length; i++) {
      fileTableIndex.set(index.fileTable![i], i);
    }
    return { index, fileTableIndex, nowNs, dirty: false };
  } catch {
    return { index: empty, fileTableIndex: new Map(), nowNs, dirty: false };
  }
}

function internDiskFileTable(state: QaDiskIndexState, file: string): number {
  const existing = state.fileTableIndex.get(file);
  if (existing !== undefined) return existing;
  state.index.fileTable ??= [];
  const id = state.index.fileTable.length;
  state.index.fileTable.push(file);
  state.fileTableIndex.set(file, id);
  return id;
}

function writeDiskIndex(root: string, state: QaDiskIndexState): void {
  if (!state.dirty) return;
  try {
    writeWhole(indexPath(root), JSON.stringify(state.index));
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

function readWorkspacePackageDirs(root: string): string[] {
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

  for (const seed of [root, ...discoverCodeDirs(root).filter(Boolean).map((d) => path.join(root, d))]) {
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

function getWorkspaceMap(root: string, memo: QaFingerprintMemo): { map: Map<string, WorkspacePkgInfo>; sig: string } {
  if (memo.workspaceMap && memo.workspaceSig !== undefined) {
    return { map: memo.workspaceMap, sig: memo.workspaceSig };
  }
  const map = new Map<string, WorkspacePkgInfo>();
  const sigParts: string[] = [];
  for (const absDir of readWorkspacePackageDirs(root)) {
    const relDir = toPosix(path.relative(root, absDir));
    let pkg: Record<string, any>;
    try {
      pkg = manifest(absDir);
    } catch {
      continue;
    }
    if (typeof pkg.name !== "string" || !pkg.name.trim()) continue;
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
  for (const dirRel of ["", ...discoverCodeDirs(root)]) {
    const absDir = dirRel ? path.join(root, dirRel) : root;
    for (const manifestName of ["Cargo.toml", "pyproject.toml", "foundry.toml"]) {
      const manifestAbs = path.join(absDir, manifestName);
      const st = statStampMemo(manifestAbs, memo);
      if (st) {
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

function directImportIdsOf(root: string, id: number, memo: QaFingerprintMemo): readonly number[] {
  let ids = memo.idToDirectIds[id];
  if (ids !== undefined) return ids;
  const targets = directImportsOf(root, memo.idToFile[id], memo);
  ids = targets.map((target) => internFileId(root, target, memo));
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
  if (Array.isArray(node)) {
    for (const item of node) pickExportTargets(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  for (const cond of EXPORT_CONDITIONS) {
    if (Object.hasOwn(rec, cond)) pickExportTargets(rec[cond], out);
  }
}

function resolvePackageExportPaths(pkg: WorkspacePkgInfo, subpath: string): string[] {
  const targets: string[] = [];
  const exp = pkg.exports;
  if (typeof exp === "string") {
    if (subpath === ".") targets.push(exp);
  } else if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const rec = exp as Record<string, unknown>;
    const hasSubpathKeys = Object.keys(rec).some((k) => k.startsWith("."));
    if (!hasSubpathKeys) {
      if (subpath === ".") pickExportTargets(rec, targets);
    } else if (Object.hasOwn(rec, subpath)) {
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
  }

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
  for (const dirRel of discoverCodeDirs(root)) {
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
  memo: QaFingerprintMemo,
  found: Set<string>,
): void {
  const dir = path.dirname(absFile);
  const baseName = path.basename(absFile);
  const stem = baseName.replace(/\.rs$/, "");
  const isModEntry = baseName === "lib.rs" || baseName === "main.rs" || baseName === "mod.rs";

  for (const match of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm)) {
    const modName = match[1]!;
    const candidates = isModEntry
      ? [path.join(dir, `${modName}.rs`), path.join(dir, modName, "mod.rs")]
      : [
          path.join(dir, stem, `${modName}.rs`),
          path.join(dir, stem, modName, "mod.rs"),
          path.join(dir, `${modName}.rs`),
          path.join(dir, modName, "mod.rs"),
        ];
    for (const candidate of candidates) {
      const hit = resolveExactWithinRoot(root, candidate, memo);
      if (hit) {
        found.add(hit);
        break;
      }
    }
  }

  const cargoDir = findEnclosingManifestDir(root, absFile, "Cargo.toml");
  const crateSrcDir = cargoDir && fs.existsSync(path.join(cargoDir, "src")) ? path.join(cargoDir, "src") : dir;
  const cratePkgName = cargoDir ? getCargoPackageName(cargoDir, memo) : null;
  const workspaceCrates = getCargoWorkspaceCrates(root, memo);

  const resolveUsePath = (origin: string, rawPath: string) => {
    const cleaned = rawPath.replace(/\s+as\s+[A-Za-z0-9_]+$/g, "").trim();
    const braceIdx = cleaned.indexOf("::{");
    const prefixStr = braceIdx >= 0 ? cleaned.slice(0, braceIdx) : cleaned;
    const prefixSegs = prefixStr.split("::").map((s) => s.trim()).filter((s) => s && s !== "*");

    const resolveExternalCrate = (segs: string[]) => {
      const targetSrcDir = cratePkgName && origin === cratePkgName ? crateSrcDir : workspaceCrates.get(origin);
      if (!targetSrcDir) return;
      const libHit = resolveExactWithinRoot(root, path.join(targetSrcDir, "lib.rs"), memo);
      if (libHit) found.add(libHit);
      if (segs.length) resolveRustModulePath(root, targetSrcDir, segs, memo, found);
    };

    const resolveOrigin = (segs: string[]) => {
      if (origin === "crate") {
        if (!resolveRustModulePath(root, crateSrcDir, segs, memo, found)) {
          const libHit = resolveExactWithinRoot(root, path.join(crateSrcDir, "lib.rs"), memo);
          if (libHit) found.add(libHit);
        }
      } else if (origin === "super") {
        const superDir = isModEntry ? path.dirname(dir) : dir;
        if (!resolveRustModulePath(root, superDir, segs, memo, found)) {
          resolveRustModulePath(root, path.dirname(dir), segs, memo, found);
        }
      } else if (origin === "self") {
        const selfDir = isModEntry ? dir : path.join(dir, stem);
        resolveRustModulePath(root, selfDir, segs, memo, found);
      } else {
        resolveExternalCrate(segs);
      }
    };

    if (braceIdx >= 0) {
      const closeBrace = cleaned.lastIndexOf("}");
      const inner = closeBrace > braceIdx ? cleaned.slice(braceIdx + 3, closeBrace) : "";
      const items = inner.split(",").map((s) => s.trim().replace(/\s+as\s+[A-Za-z0-9_]+$/, "")).filter(Boolean);
      if (prefixSegs.length) resolveOrigin(prefixSegs);
      for (const item of items) {
        if (item === "self" || item === "*") continue;
        const itemSegs = item.split("::").map((s) => s.trim()).filter(Boolean);
        resolveOrigin([...prefixSegs, ...itemSegs]);
      }
    } else if (prefixSegs.length) {
      resolveOrigin(prefixSegs);
    } else {
      resolveExternalCrate([]);
    }
  };

  for (const match of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(crate|super|self|[A-Za-z_][A-Za-z0-9_]*)(?:::([^;]+))?;/gm)) {
    const origin = match[1]!;
    const rest = match[2] ?? "";
    if (origin === "crate" || origin === "super" || origin === "self" || (cratePkgName && origin === cratePkgName) || workspaceCrates.has(origin)) {
      resolveUsePath(origin, rest);
    }
  }
}

function resolvePythonModule(
  root: string,
  baseDir: string,
  modParts: readonly string[],
  memo: QaFingerprintMemo,
  found: Set<string>,
): boolean {
  if (!modParts.length) return false;
  for (let len = modParts.length; len >= 1; len--) {
    const sub = modParts.slice(0, len);
    const asPy = resolveExactWithinRoot(root, path.join(baseDir, ...sub.slice(0, -1), `${sub[sub.length - 1]}.py`), memo);
    if (asPy) {
      found.add(asPy);
      return true;
    }
    const asInit = resolveExactWithinRoot(root, path.join(baseDir, ...sub, "__init__.py"), memo);
    if (asInit) {
      found.add(asInit);
      return true;
    }
  }
  return false;
}

function parsePyImportList(raw: string): string[] {
  return raw
    .replace(/[()]/g, "")
    .split(",")
    .map((s) => s.trim().split(/\s+as\s+/i, 1)[0]?.trim())
    .filter((s): s is string => Boolean(s && s !== "*"));
}

function extractPythonImports(
  root: string,
  absFile: string,
  text: string,
  memo: QaFingerprintMemo,
  found: Set<string>,
): void {
  const dir = path.dirname(absFile);
  const pyProjectDir = findEnclosingManifestDir(root, absFile, "pyproject.toml");
  const searchBases = [...new Set([
    ...(pyProjectDir ? [path.join(pyProjectDir, "src"), pyProjectDir] : []),
    path.join(root, "src"),
    root,
  ])];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const relFrom = /^from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(.+)$/.exec(line);
    if (relFrom) {
      const dots = relFrom[1]!.length;
      let baseDir = dir;
      for (let d = 1; d < dots; d++) baseDir = path.dirname(baseDir);
      const modPart = relFrom[2]!;
      const modParts = modPart ? modPart.split(".").filter(Boolean) : [];
      const importedNames = parsePyImportList(relFrom[3]!);

      if (modParts.length) {
        resolvePythonModule(root, baseDir, modParts, memo, found);
        for (const name of importedNames) {
          resolvePythonModule(root, baseDir, [...modParts, name], memo, found);
        }
      } else {
        for (const name of importedNames) {
          resolvePythonModule(root, baseDir, [name], memo, found);
        }
      }
      continue;
    }

    const absFrom = /^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/.exec(line);
    if (absFrom) {
      const modParts = absFrom[1]!.split(".").filter(Boolean);
      const importedNames = parsePyImportList(absFrom[2]!);
      for (const base of searchBases) {
        const hit = resolvePythonModule(root, base, modParts, memo, found);
        for (const name of importedNames) {
          resolvePythonModule(root, base, [...modParts, name], memo, found);
        }
        if (hit) break;
      }
      continue;
    }

    const plainImp = /^import\s+(.+)$/.exec(line);
    if (plainImp) {
      for (const rawPart of plainImp[1]!.split(",")) {
        const modStr = rawPart.trim().split(/\s+as\s+/i, 1)[0]?.trim();
        if (!modStr) continue;
        const modParts = modStr.split(".").filter(Boolean);
        for (const base of searchBases) {
          if (resolvePythonModule(root, base, modParts, memo, found)) break;
        }
      }
    }
  }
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

function listTargetSourceFiles(
  root: string,
  targetDir: string,
  ext: ".swift" | ".kt",
  memo: QaFingerprintMemo,
): readonly string[] {
  memo.targetModuleFiles ??= new Map();
  const key = `${targetDir}\0${ext}`;
  const cached = memo.targetModuleFiles.get(key);
  if (cached !== undefined) return cached;

  const out: string[] = [];
  if (fs.statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of fs.globSync(`**/*${ext}`, {
      cwd: targetDir,
      withFileTypes: true,
      exclude: (entry) => UNREAD.test(entry.name),
    })) {
      if (!entry.isFile()) continue;
      const hit = resolveExactWithinRoot(root, path.join(entry.parentPath, entry.name), memo);
      if (hit) out.push(hit);
    }
  }
  out.sort();
  memo.targetModuleFiles.set(key, out);
  return out;
}

function extractTargetModuleClosure(
  root: string,
  absFile: string,
  ext: ".swift" | ".kt",
  memo: QaFingerprintMemo,
  found: Set<string>,
): void {
  const selfRel = toRelWithinRoot(root, absFile);
  if (ext === ".swift") {
    const swiftPkgDir = findEnclosingManifestDir(root, absFile, "Package.swift") ?? root;
    const sourcesDir = path.join(swiftPkgDir, "Sources");
    for (const file of listTargetSourceFiles(root, sourcesDir, ".swift", memo)) {
      if (file !== selfRel) found.add(file);
    }
    return;
  }
  const gradleDir =
    findEnclosingManifestDir(root, absFile, "build.gradle.kts")
    ?? findEnclosingManifestDir(root, absFile, "build.gradle")
    ?? root;
  for (const sub of ["src/main/kotlin", "src/main/java"]) {
    for (const file of listTargetSourceFiles(root, path.join(gradleDir, sub), ".kt", memo)) {
      if (file !== selfRel) found.add(file);
    }
  }
}

/** Extract direct local/workspace/module dependencies of a source or test file across all supported languages. */
export function extractDirectImports(
  root: string,
  absFile: string,
  text: string,
  memo?: QaFingerprintMemo,
): { files: string[]; hasUnresolvedImport: boolean } {
  const resolvedRoot = memo?.root ?? fs.realpathSync(path.resolve(root));
  const activeMemo = memo ?? createQaFingerprintMemo(undefined, resolvedRoot);
  const found = new Set<string>();
  let hasUnresolvedImport = false;
  const ext = path.extname(absFile).toLowerCase();

  if (ext === ".rs") {
    extractRustImports(resolvedRoot, absFile, text, activeMemo, found);
  } else if (ext === ".py") {
    extractPythonImports(resolvedRoot, absFile, text, activeMemo, found);
  } else if (ext === ".sol") {
    extractSolidityImports(resolvedRoot, absFile, text, activeMemo, found);
  } else if (ext === ".swift" || ext === ".kt") {
    extractTargetModuleClosure(resolvedRoot, absFile, ext, activeMemo, found);
  } else {
    const { map: workspaceMap } = getWorkspaceMap(resolvedRoot, activeMemo);
    for (const pattern of [FROM_IMPORT_RE, SIDE_EFFECT_IMPORT_RE, CALL_IMPORT_RE]) {
      pattern.lastIndex = 0;
      for (const match of text.matchAll(pattern)) {
        const spec = match[2];
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const target = resolveLocalImport(resolvedRoot, absFile, spec, activeMemo);
          if (target) found.add(target);
          else hasUnresolvedImport = true;
        } else if (workspaceMap.size > 0) {
          const targets = resolveWorkspaceImport(resolvedRoot, spec, workspaceMap, activeMemo);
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
  const { files: result, hasUnresolvedImport } = extractDirectImports(root, abs, text, memo);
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
    for (const targetId of directImportIdsOf(root, id, memo)) {
      const marks = ensureCapacity(targetId);
      if (marks[targetId] !== epoch) {
        marks[targetId] = epoch;
        visitedIds.push(targetId);
        queueIds.push(targetId);
        queueDepths.push(depth + 1);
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

function collectStoryConfigAndLock(
  root: string,
  story: QaStory,
  pkgIndices: readonly number[],
  memo: QaFingerprintMemo,
): { configFiles: string[]; configChunk: string; configChunkHash: string; lockDigest: string } {
  const dirs = new Set<string>([""]);
  if (story.owner) dirs.add(`${story.owner}/`);
  if (!memo.workspaceList) getWorkspaceMap(root, memo);
  const wsList = memo.workspaceList ?? [];
  const workspaceDirs = new Set<string>([root]);
  if (story.owner) workspaceDirs.add(path.join(root, story.owner));

  memo.codeDirs ??= discoverCodeDirs(root);
  for (const file of [...story.srcFiles, ...story.testFiles, ...story.qaFiles]) {
    const prefix = longestCodeDirPrefix(file, memo.codeDirs);
    if (prefix) dirs.add(prefix);
  }

  for (const idx of pkgIndices) {
    const pkg = wsList[idx];
    if (!pkg) continue;
    dirs.add(`${pkg.relDir}/`);
    workspaceDirs.add(pkg.absDir);
  }

  const dirsKey = [...dirs].sort().join("\0");
  let configInfo = memo.configChunks.get(dirsKey);
  if (!configInfo) {
    const configSet = new Set<string>();
    for (const dir of dirs) {
      for (const name of STORY_CONFIG_FILES) {
        const rel = `${dir}${name}`;
        if (isFileMemo(path.join(root, rel), memo)) configSet.add(rel);
      }
    }
    const configFiles = [...configSet].sort();
    const parts: string[] = [];
    for (const file of configFiles) {
      parts.push(`\0CONFIG\0${file}\0${fileDigestMemo(root, path.join(root, file), memo)}`);
    }
    const configChunk = parts.join("");
    const configChunkHash = createHash("sha256").update(configChunk).digest("hex").slice(0, 16);
    configInfo = { configFiles, configChunk, configChunkHash };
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
    configChunkHash: configInfo.configChunkHash,
    lockDigest,
  };
}

function isCleanSettledClosureFile(
  root: string,
  file: string,
  workspaceSig: string,
  memo: QaFingerprintMemo,
): boolean {
  const cached = memo.cleanSettledFiles.get(file);
  if (cached !== undefined) return cached;
  const disk = memo.disk;
  if (!disk) {
    memo.cleanSettledFiles.set(file, false);
    return false;
  }
  const entry = ownGet(disk.index.files, file);
  if (!entry || !entry.settled || entry.hasUnresolvedImport) {
    memo.cleanSettledFiles.set(file, false);
    return false;
  }
  if (SCANNABLE_CODE_FILE.test(file) && (entry.workspaceSig !== workspaceSig || entry.directImports === undefined)) {
    memo.cleanSettledFiles.set(file, false);
    return false;
  }
  const stampInfo = statStampMemo(path.join(root, file), memo);
  const ok = Boolean(stampInfo && stampInfo.settled && stampInfo.stamp === entry.stamp);
  memo.cleanSettledFiles.set(file, ok);
  return ok;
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
  const maxDepth = options.maxImportDepth ?? 4;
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
  const seedFiles = [...story.srcFiles, ...story.testFiles, ...story.qaFiles];
  const canonicalSeeds = [...new Set(seedFiles.map((raw) => raw.replaceAll("\\", "/")))].sort();
  const seedKey = canonicalSeeds.join("\0");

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

  const disk = memo.disk;
  const diskMeta = disk
    ? {
        workspaceSig: getWorkspaceMap(resolvedRoot, memo).sig,
        emulatorChunkHash: emulatorData.chunk
          ? createHash("sha256").update(emulatorData.chunk).digest("hex").slice(0, 16)
          : "",
        importedSpecsHash: importedSpecsChunk
          ? createHash("sha256").update(importedSpecsChunk).digest("hex").slice(0, 16)
          : "",
      }
    : undefined;

  if (disk && diskMeta) {
    const { workspaceSig, emulatorChunkHash, importedSpecsHash } = diskMeta;
    const cachedStory = ownGet(disk.index.storyCache, story.id);
    const table = disk.index.fileTable;
    if (
      cachedStory
      && table
      && Array.isArray(cachedStory.closureIds)
      && cachedStory.specSectionHash === specSectionHash
      && cachedStory.seedKey === seedKey
      && cachedStory.maxDepth === maxDepth
      && cachedStory.manifestPath === manifestPath
      && cachedStory.workspaceSig === workspaceSig
      && cachedStory.emulatorChunkHash === emulatorChunkHash
      && cachedStory.importedSpecsHash === importedSpecsHash
    ) {
      let closureOk = true;
      const closureFiles = new Array<string>(cachedStory.closureIds.length);
      for (let i = 0; i < cachedStory.closureIds.length; i++) {
        const file = table[cachedStory.closureIds[i]];
        if (!file || !isCleanSettledClosureFile(resolvedRoot, file, workspaceSig, memo)) {
          closureOk = false;
          break;
        }
        closureFiles[i] = file;
      }
      if (closureOk) {
        const cfg = collectStoryConfigAndLock(resolvedRoot, story, cachedStory.pkgIndices, memo);
        if (cfg.configChunkHash === cachedStory.configChunkHash && cfg.lockDigest === cachedStory.lockDigest) {
          const emulatorFiles = [...emulatorData.files];
          return {
            fingerprint: cachedStory.fingerprint,
            closureFiles,
            emulatorFiles,
            trackedFiles: buildTrackedFiles(closureFiles, cfg.configFiles, emulatorFiles),
          };
        }
      }
    }
  }

  const closure = collectImportClosure(resolvedRoot, canonicalSeeds, maxDepth, memo);
  const { configFiles, configChunk, configChunkHash, lockDigest } = collectStoryConfigAndLock(
    resolvedRoot,
    story,
    closure.pkgIndices,
    memo,
  );

  const hash = createHash("sha256");
  hash.update("vibestack-qa-fp-v2\0");
  hash.update(specSectionHash);
  if (importedSpecsChunk) hash.update(importedSpecsChunk);
  if (closure.codeChunk) hash.update(closure.codeChunk);
  if (configChunk) hash.update(configChunk);
  if (lockDigest) hash.update(`\0LOCK\0${lockDigest}`);
  if (emulatorData.chunk) hash.update(emulatorData.chunk);

  const fingerprint = hash.digest("hex");
  const closureFiles = [...closure.files];
  const emulatorFiles = [...emulatorData.files];
  const trackedFiles = buildTrackedFiles(closureFiles, configFiles, emulatorFiles);

  if (disk && diskMeta) {
    const { workspaceSig, emulatorChunkHash, importedSpecsHash } = diskMeta;
    disk.index.storyCache ??= nullProtoRecord<QaCachedStoryFp>();
    const prev = ownGet(disk.index.storyCache, story.id);
    const same = prev
      && prev.fingerprint === fingerprint
      && prev.specSectionHash === specSectionHash
      && prev.seedKey === seedKey
      && prev.configChunkHash === configChunkHash
      && prev.lockDigest === lockDigest
      && prev.emulatorChunkHash === emulatorChunkHash
      && prev.importedSpecsHash === importedSpecsHash
      && prev.workspaceSig === workspaceSig;
    if (!same) {
      disk.index.storyCache[story.id] = {
        specSectionHash,
        seedKey,
        maxDepth,
        manifestPath,
        workspaceSig,
        configChunkHash,
        lockDigest,
        emulatorChunkHash,
        importedSpecsHash,
        fingerprint,
        closureIds: closureFiles.map((file) => internDiskFileTable(disk, file)),
        pkgIndices: [...closure.pkgIndices],
      };
      disk.dirty = true;
    }
  }

  return {
    fingerprint,
    closureFiles,
    emulatorFiles,
    trackedFiles,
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

  if (cached && cached.specDir === specDir) {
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
        && existing.citationsSpecDir === specDir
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
          citationsSpecDir: specDir,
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

const RECEIPTS_LOCK_STALE_MS = 10_000;
const RECEIPTS_LOCK_TIMEOUT_MS = 5_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function withReceiptsLock<T>(root: string, fn: () => T): T {
  const file = receiptsPath(root);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, "receipts.lock");
  const deadline = Date.now() + RECEIPTS_LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      const stat = fs.statSync(lockFile, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > RECEIPTS_LOCK_STALE_MS) {
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        fs.rmSync(lockFile, { force: true });
        break;
      }
      Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      fs.rmSync(lockFile, { force: true });
    }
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
  const defaultBranch = getDefaultBranch(root);
  const file = receiptsPath(root);
  if (!fs.existsSync(file)) return emptyStore(defaultBranch);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as { version?: unknown }).version !== QA_SCHEMA_VERSION
      || typeof (parsed as { branches?: unknown }).branches !== "object"
      || (parsed as { branches?: unknown }).branches === null
    ) {
      return emptyStore(defaultBranch);
    }
    const store = parsed as QaReceiptStore;
    const branches = nullProtoRecord<Record<string, QaReceipt>>();
    for (const [branchName, entries] of Object.entries(store.branches)) {
      if (!entries || typeof entries !== "object") continue;
      branches[branchName] = toNullProtoRecord(entries);
    }
    return {
      version: QA_SCHEMA_VERSION,
      defaultBranch: typeof store.defaultBranch === "string" && store.defaultBranch ? store.defaultBranch : defaultBranch,
      branches,
    };
  } catch {
    return emptyStore(defaultBranch);
  }
}

function lookupReceipt(store: QaReceiptStore, storyId: string, branch: string): QaReceipt | undefined {
  const exact = ownGet(ownGet(store.branches, branch), storyId);
  if (exact) return exact;
  if (branch !== store.defaultBranch) {
    const fallback = ownGet(ownGet(store.branches, store.defaultBranch), storyId);
    if (fallback) return fallback;
  }
  return undefined;
}

/** Batch-record one or more story QA pass/fail receipts with a single read + single atomic write. */
export function recordQaReceipts(root: string, inputs: readonly RecordQaReceiptInput[]): QaReceipt[] {
  if (inputs.length === 0) return [];
  const resolvedRoot = path.resolve(root);
  const defaultCurrentBranch = inputs.some((item) => !item.branch?.trim())
    ? getCurrentBranch(resolvedRoot)
    : "";

  return withReceiptsLock(resolvedRoot, () => {
    const store = readQaReceipts(resolvedRoot);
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
  const existed = fs.existsSync(cacheDir);
  fs.rmSync(cacheDir, { recursive: true, force: true });
  return { removed: existed, path: cacheDir };
}

/**
 * Plan which stories are cached, stale, failed, new, or uncovered, and select
 * the minimal set of stories & test files to run.
 */
export function planQa(root: string, options: QaPlanOptions = {}): QaPlan {
  const resolvedRoot = fs.realpathSync(path.resolve(root));
  const branch = options.branch?.trim() || getCurrentBranch(resolvedRoot);
  const store = readQaReceipts(resolvedRoot);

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

    const receipt = lookupReceipt(store, story.id, branch);
    const touchedChangedFiles = fp.trackedFiles.filter((file) => changedSet.has(file));

    let status: QaStoryPlanStatus;
    let reason: string;

    if (!receipt) {
      if (story.coverage === "uncovered") {
        status = "uncovered";
        reason = "no citing tests or QA flows yet";
      } else {
        status = "new";
        reason = "no cached QA receipt yet";
      }
    } else if (receipt.status === "fail") {
      status = "failed";
      reason = `last receipt failed on ${receipt.branch}`;
    } else if (receipt.fingerprint === fp.fingerprint) {
      status = "cached";
      reason = receipt.branch === branch
        ? "fingerprint matches cached passing receipt"
        : `fingerprint matches cached passing receipt on ${receipt.branch}`;
    } else {
      status = "stale";
      reason = touchedChangedFiles.length
        ? `fingerprint changed (${touchedChangedFiles.slice(0, 3).join(", ")})`
        : "story, code, or emulator fingerprint changed";
    }

    const selected = changedOnly
      ? (Boolean(options.noCache) && status === "cached" && touchedChangedFiles.length > 0)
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
    defaultBranch: store.defaultBranch,
    changedFiles,
    unmappedChangedFiles,
    warnings,
    stories: entries,
    selectedStories,
    selectedTestFiles,
    summary,
  };
}
