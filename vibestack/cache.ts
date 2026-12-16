import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { constants as zlibConstants, gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { cacheDirectory } from "./config.ts";
import { fileDigest, sha, tokenize } from "./util.ts";
import { checkEvaluator, currentCheckMemo, type Evaluator, executableDigest, InstallationChanged, LASTING, lasting, packageLocation, packageRoots, withCheckMemo } from "./installed.ts";
import { findBin, findDafny, formatStamp, isPidAlive, NEEDS_DAFNY, tryLock, writeWhole } from "./run.ts";
import {
  cacheCredentials,
  type DafnyInstall,
  decodeStamps,
  encodeStamps,
  fileStamp,
  findVibelangBinary,
  packageVersion,
  type ParsedStamp,
  parseStamps,
  readDafnyIdentity,
  readDafnyInstallation,
  readDafnyVersion,
  resolveSolver,
  sameFiles,
  sameParsed,
  solverCandidates,
  solverStamp,
} from "./toolchain.ts";

export { cacheCredentials, executableDigest };

const ZSTD_FAST = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } } as const;
const MAX_DECOMPRESS_BYTES = 256 * 1024 * 1024;
const zstdFast = (input: string | Uint8Array) => zstdCompressSync(input, ZSTD_FAST);
const zstdDecompressBounded = (input: Buffer) => zstdDecompressSync(input, { maxOutputLength: MAX_DECOMPRESS_BYTES });
const gunzipBounded = (input: Buffer) => gunzipSync(input, { maxOutputLength: MAX_DECOMPRESS_BYTES });
const hashFileBytes = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
/**
 * Dafny's files and their stamps, as installed now: read once for each check (`steady`), and on
 * every call outside one.
 */
type SharedCasInfo = { casDir: string; fallbackMainCache?: string } | null;
type Check = {
  installation?: DafnyInstall | { at: string; files?: undefined };
  programs: Map<string, Program | undefined>;
  evaluators: Map<string, Evaluator>;
  cacheDirs: Map<string, string>;
  sharedCas: Map<string, SharedCasInfo>;
  dirGzEntries: Map<string, Set<string>>;
  installedPackages: Map<string, string[]>;
  pending: Map<string, { root: string; bytes: Buffer }>;
  pendingDafny: Map<string, { root: string; bytes: Buffer }>;
  verify: Set<Pick<Program, "unchanged">>;
  isolatedVerified: Map<Program, string>;
  solverAt?: string;
  dafnyBytes: number;
  dafnyNeedsAll?: boolean;
  touched: Set<string>;
  bytes: number;
  lastPublished: number;
  changed?: boolean;
  closed?: boolean;
  certified?: boolean;
};
const checking = new AsyncLocalStorage<Check>();
export const inSteadyCheck = () => !!checking.getStore();

export const USE_TOUCH_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_ENTRIES = 256;
const MAX_PENDING_BYTES = 32 * 1024 ** 2;
const PUBLISH_INTERVAL_MS = 15_000;
const SLOW_ACTION_PUBLISH_GAP_MS = 5_000;

function pendingLimit(check: Check) {
  return check.pending.size + check.pendingDafny.size >= MAX_PENDING_ENTRIES || check.bytes + check.dafnyBytes >= MAX_PENDING_BYTES;
}

function includePrograms(check: Check, scope: "all" | "lsc" = "all") {
  for (const [key, program] of check.programs) {
    if (!program?.id) continue;
    if (scope === "all" || key.startsWith("lsc\0")) check.verify.add(program);
  }
  if (scope === "all") {
    for (const evaluator of check.evaluators.values()) check.verify.add(evaluator);
  }
}

function resetPending(check: Check) {
  check.pending.clear();
  check.pendingDafny.clear();
  check.verify.clear();
  check.dafnyBytes = 0;
  check.dafnyNeedsAll = false;
  check.bytes = 0;
}

function verifyPrograms(check: Check, scope: "none" | "lsc" | "all"): boolean {
  if (scope === "all") includePrograms(check, "all");
  else if (scope === "lsc") includePrograms(check, "lsc");
  const replaced = [...check.verify].some((tool) => !tool.unchanged());
  if (!replaced && !check.changed) return true;
  check.changed = true;
  resetPending(check);
  if (replaced) throw new InstallationChanged();
  return false;
}

function publishChecked(check = checking.getStore()) {
  if (!check) return;
  if (!verifyPrograms(check, "none") || !check.pending.size) return;
  for (const [file, { root, bytes }] of check.pending) writeCacheReceipt(root, file, bytes);
  check.pending.clear();
  check.verify.clear();
  check.bytes = 0;
  check.lastPublished = performance.now();
}

function publishDafny(check: Check, complete = false) {
  const scope = complete || check.dafnyNeedsAll ? "all" : "lsc";
  if (scope === "all") {
    if (!verifyPrograms(check, "all")) return;
  } else {
    const lscTools: Pick<Program, "unchanged">[] = [];
    for (const [key, program] of check.programs) {
      if (program?.id && key.startsWith("lsc\0")) lscTools.push(program);
    }
    const replaced = lscTools.some((tool) => !tool.unchanged());
    if (replaced || check.changed) {
      check.changed = true;
      resetPending(check);
      if (replaced) throw new InstallationChanged();
      return;
    }
  }
  const installed = check.installation;
  if ((installed && (installed.files ? !installed.unchanged() : checking.exit(installation).at !== installed.at))
    || (check.solverAt !== undefined && solverStamp(solverCandidates()) !== check.solverAt)) {
    check.changed = true;
    resetPending(check);
    throw new InstallationChanged();
  }
  for (const [file, { root, bytes }] of check.pendingDafny) writeCacheReceipt(root, file, bytes);
  check.pendingDafny.clear();
  check.dafnyBytes = 0;
  check.dafnyNeedsAll = false;
}

export function certifyInstallation() {
  const check = checking.getStore();
  if (!check) return;
  publishDafny(check, true);
  if (check.changed) throw new InstallationChanged();
  for (const [file, { root, bytes }] of check.pending) writeCacheReceipt(root, file, bytes);
  resetPending(check);
  check.certified = true;
}

function installation(): DafnyInstall | { at: string; files?: undefined } {
  const scope = checking.getStore();
  return scope ? (scope.installation ??= readDafnyInstallation()) : readDafnyInstallation();
}
/** Run a check, which reads Dafny's installation once: its final certification checks that installation even after a wholly warm run. */
export const steady = <T>(run: () => Promise<T>) => withCheckMemo(() => {
  const check: Check = {
    programs: new Map(),
    evaluators: currentCheckMemo()!.evaluators,
    cacheDirs: new Map(),
    sharedCas: new Map(),
    dirGzEntries: new Map(),
    installedPackages: new Map(),
    pending: new Map(),
    pendingDafny: new Map(),
    verify: new Set(),
    isolatedVerified: new Map(),
    touched: new Set(),
    bytes: 0,
    dafnyBytes: 0,
    lastPublished: -Infinity,
  };
  return checking.run(check, async () => {
    try {
      const result = await run();
      if (!check.certified) certifyInstallation();
      return result;
    } finally {
      check.closed = true;
      resetPending(check);
    }
  });
});

export async function withStableInstallation<T>(attempt: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try { return await steady(attempt); } catch (error) {
      if (!(error instanceof InstallationChanged) || retries === 2) throw error;
    }
  }
}

function perCheck<T>(read: () => Promise<T>): () => Promise<T> {
  const known = new WeakMap<Check, Promise<T>>();
  return () => {
    const scope = checking.getStore();
    if (!scope) return read();
    let result = known.get(scope);
    if (!result) known.set(scope, result = read().catch((e) => { known.delete(scope); throw e; }));
    return result;
  };
}

const TOOL_PACKAGES: Record<"quint" | "lsc", { readonly pkg: string; readonly skipPackages?: readonly string[] }> = {
  quint: { pkg: "@informalsystems/quint" },
  lsc: { pkg: "lemmascript", skipPackages: ["lemmascript-guard", "lemmascript-claimcheck"] },
};
const toolScriptName = (tool: keyof typeof TOOL_PACKAGES) => (tool === "quint" ? "simulator" : "lsc-worker");
const toolScriptPath = (tool: keyof typeof TOOL_PACKAGES) => path.join(import.meta.dirname, `${toolScriptName(tool)}${ext}`);
const SKIPPED_DOC_NAME = /^(?:README|CHANGELOG|HISTORY|CONTRIBUTING|AUTHORS|NOTICE|LICENSE|LICENCE|COPYING)(?:\.[^.]*)?$/i;
const isSkippedToolFile = (pkgName: string, entryName: string) =>
  /\.map$/i.test(entryName)
  || /\.md$/i.test(entryName)
  || SKIPPED_DOC_NAME.test(entryName)
  || (pkgName !== "typescript" && /\.d\.[cm]?ts$/i.test(entryName));

const MAX_PKG_DIGEST_ENTRIES = 512;
type PkgDigestEntry = { sig: string; digest: string; at: number };
let pkgDigestsCache: Record<string, PkgDigestEntry> | undefined;
let pkgDigestsDirty = false;
let pkgDigestsHooked = false;
const pkgDigestsFile = () => path.join(path.dirname(LASTING), "programs", ".pkg-digests.json");

function loadPkgDigests(): Record<string, PkgDigestEntry> {
  if (pkgDigestsCache) return pkgDigestsCache;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(pkgDigestsFile(), "utf8"));
    if (raw && typeof raw === "object") {
      const valid: Record<string, PkgDigestEntry> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === "object" && "sig" in v && "digest" in v && typeof v.sig === "string" && typeof v.digest === "string") {
          valid[k] = { sig: v.sig, digest: v.digest, at: "at" in v && typeof v.at === "number" ? v.at : 0 };
        }
      }
      pkgDigestsCache = valid;
      return valid;
    }
  } catch { /* fresh digest table */ }
  pkgDigestsCache = {};
  return pkgDigestsCache;
}

function flushPkgDigests() {
  if (!pkgDigestsDirty || !pkgDigestsCache) return;
  const file = pkgDigestsFile();
  let release: (() => void) | number | undefined;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    release = tryLock(`${file}.lock`);
    if (typeof release === "number") return;
    let disk: Record<string, PkgDigestEntry> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") disk = parsed as Record<string, PkgDigestEntry>;
    } catch { /* fresh */ }
    const merged = Object.entries({ ...disk, ...pkgDigestsCache })
      .sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, MAX_PKG_DIGEST_ENTRIES);
    writeWhole(file, JSON.stringify(Object.fromEntries(merged)));
    pkgDigestsDirty = false;
  } catch { /* optional cache */ } finally {
    if (typeof release === "function") release();
  }
}

function cachedPkgDigest(dir: string, sig: string, compute: () => string): string {
  const table = loadPkgDigests();
  const known = table[dir];
  if (known && known.sig === sig) {
    known.at = Date.now();
    return known.digest;
  }
  const digest = compute();
  table[dir] = { sig, digest, at: Date.now() };
  pkgDigestsDirty = true;
  if (!pkgDigestsHooked) {
    pkgDigestsHooked = true;
    process.once("exit", flushPkgDigests);
  }
  return digest;
}

const packageName = (name: string) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
const NODE_FLAGS = ["NODE_OPTIONS", "NODE_PRESERVE_SYMLINKS", "NODE_PRESERVE_SYMLINKS_MAIN"] as const;
const nodeFlags = () => JSON.stringify(NODE_FLAGS.map((name) => process.env[name] ?? ""));
type Isolated = { dir: string; entry: string; script?: string };
type Program = { exe: string; unchanged: () => boolean; verifyIsolated?: () => boolean } & ({ id: string; isolated: Isolated } | { id: undefined; isolated?: never });
const latest = new Map<string, Program>();

const isoIndexPath = (index: string) => index.replace(/\.json\.zst$/, ".iso.zst");
const viewManifestPath = (view: string) => path.join(view, ".iso-manifest.zst");
const leasesDir = (cacheDir: string) => path.join(cacheDir, "programs", ".leases");
const locksDir = (cacheDir: string) => path.join(cacheDir, "programs", ".locks");
const activeLeases = new Set<string>();
let leaseExitHooked = false;

function acquireViewLease(cacheDir: string, viewName: string) {
  const dir = leasesDir(cacheDir);
  const lease = path.join(dir, `${viewName}.${process.pid}`);
  if (activeLeases.has(lease)) return;
  const release = acquireProgramLock(path.join(locksDir(cacheDir), "prune.lock"));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(lease, "");
    activeLeases.add(lease);
    if (!leaseExitHooked) {
      leaseExitHooked = true;
      process.once("exit", () => {
        for (const file of activeLeases) {
          try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
        }
        activeLeases.clear();
      });
    }
  } finally {
    release?.();
  }
}

function writeOnceAtomic(target: string, bytes: Buffer, expectedDigest: string) {
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    try {
      fs.linkSync(tmp, target);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && hashFileBytes(target) === expectedDigest) return;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  writeWhole(target, bytes);
}

function buildSourceDirs(graphDirs: readonly string[], isolatedRoot: string) {
  return graphDirs.map((dir, index) => ({
    prefix: dir + path.sep,
    dst: path.join(isolatedRoot, "packages", String(index)),
  })).sort((a, b) => b.prefix.length - a.prefix.length);
}

function verifyHardlinkCtimeOnly(
  file: string,
  prevDev: bigint,
  prevIno: bigint,
  prevSize: bigint,
  prevMtimeNs: bigint,
  ownerMode: bigint,
  sourceDirs: readonly { prefix: string; dst: string }[],
): fs.BigIntStats | undefined {
  let realFile: string;
  let stat: fs.BigIntStats;
  try {
    stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink < 2n) return undefined;
    if (stat.dev !== prevDev || stat.ino !== prevIno || stat.size !== prevSize || stat.mtimeNs !== prevMtimeNs || (stat.mode & 0o700n) !== ownerMode) return undefined;
    realFile = fs.realpathSync(file);
  } catch { return undefined; }
  const owner = sourceDirs.find((entry) => realFile.startsWith(entry.prefix));
  if (!owner) return undefined;
  const copyPath = path.join(owner.dst, realFile.slice(owner.prefix.length));
  try {
    const copyStat = fs.statSync(copyPath, { bigint: true });
    if (!copyStat.isFile() || ownerMode !== (copyStat.mode & 0o700n)) return undefined;
    if (!fs.readFileSync(file).equals(fs.readFileSync(copyPath))) return undefined;
    const after = fs.statSync(file, { bigint: true });
    if (!after.isFile() || after.dev !== prevDev || after.ino !== prevIno || after.size !== prevSize || after.mtimeNs !== prevMtimeNs || (after.mode & 0o700n) !== ownerMode) return undefined;
    return after;
  } catch { return undefined; }
}

function verifyObservedFiles(
  observations: Map<string, string>,
  links: Map<string, string>,
  graph: readonly { dir: string }[],
  isolatedRoot: string,
): boolean {
  if (sameFiles(observations, links)) return true;
  if (!sameFiles([], links)) return false;
  const sourceDirs = buildSourceDirs(graph.map((node) => node.dir), isolatedRoot);
  for (const [file, expectedStamp] of observations) {
    const current = fileStamp(file);
    if (current === expectedStamp) continue;
    if (!expectedStamp || !current) return false;
    const prev = expectedStamp.split(":");
    const next = current.split(":");
    if (prev.length !== 6 || next.length !== 6 || prev[0] !== next[0] || prev[1] !== next[1] || prev[2] !== next[2] || prev[3] !== next[3] || prev[5] !== next[5]) return false;
    const after = verifyHardlinkCtimeOnly(file, BigInt(prev[0]), BigInt(prev[1]), BigInt(prev[2]), BigInt(prev[3]), BigInt(prev[5]), sourceDirs);
    if (!after) return false;
    observations.set(file, formatStamp(after));
  }
  return true;
}

function verifyParsedSourceFiles(
  parsedFiles: ParsedStamp[],
  parsedLinks: readonly ParsedStamp[],
  sourceDirs: readonly { prefix: string; dst: string }[],
): boolean {
  if (sameParsed(parsedFiles, true) && sameParsed(parsedLinks, false)) return true;
  if (!sameParsed(parsedLinks, false)) return false;
  for (let i = 0; i < parsedFiles.length; i++) {
    const entry = parsedFiles[i];
    if (sameParsed([entry], true)) continue;
    const [file, empty, dev, ino, size, mtimeNs, , ownerMode] = entry;
    if (empty) return false;
    const after = verifyHardlinkCtimeOnly(file, dev, ino, size, mtimeNs, ownerMode, sourceDirs);
    if (!after) return false;
    parsedFiles[i] = [file, false, after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs, ownerMode];
  }
  return true;
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function acquireProgramLock(lockFile: string, view?: string): (() => void) | undefined {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + 60_000;
  let delay = 25;
  while (true) {
    const held = tryLock(lockFile);
    if (typeof held === "function") return held;
    if (view ? fs.existsSync(view) : held === process.pid) return undefined;
    if (Date.now() >= deadline) throw new InstallationChanged();
    sleepSync(delay);
    delay = Math.min(200, delay * 2);
  }
}

function virtualStore(dir: string): string | undefined {
  for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) if (path.basename(at) === ".pnpm") return at;
  return undefined;
}

function pnpmSearchPaths(from: string, store: string): string[] {
  const paths: string[] = [];
  for (let dir = from; dir.startsWith(store + path.sep) || dir === store; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") paths.push(path.join(dir, "node_modules"));
  }
  return paths;
}

function shimNode(exe: string, text: string, observe: (file: string) => boolean): string | undefined {
  const windows = process.platform === "win32";
  const guard = windows ? '@IF EXIST "%~dp0\\node.exe" (' : 'if [ -x "$basedir/node" ]; then';
  const adjacentCall = windows ? /^  "%~dp0\\node\.exe" /m : /^  exec "\$basedir\/node" /m;
  const pathCall = windows ? /^  node /m : /^  exec node /m;
  if (!text.split(/\r?\n/).includes(guard) || !adjacentCall.test(text) || !pathCall.test(text) || /^ *(?:export |@SET "?)?PATH=/im.test(text)) return undefined;
  const executable = (file: string) => {
    if (!observe(file)) return false;
    if (windows) return true;
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  };
  const adjacent = path.join(path.dirname(exe), windows ? "node.exe" : "node");
  let chosen = executable(adjacent) ? adjacent : undefined;
  if (!chosen) {
    // cmd.exe also searches the spawned working directory and PATHEXT.
    if (windows) return undefined;
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!path.isAbsolute(dir)) return undefined;
      const candidate = path.join(dir, "node");
      if (executable(candidate)) { chosen = candidate; break; }
    }
  }
  if (!chosen) return undefined;
  const resolved = fs.realpathSync(chosen);
  return resolved === fs.realpathSync(process.execPath) && observe(resolved)
    ? `node@${process.versions.node.split(".")[0]}:${process.platform}:${process.arch}`
    : undefined;
}

const PNPM_SHIM = [
  "#!/bin/sh",
  "basedir=$(dirname \"$(echo \"$0\" | sed -e 's,\\\\,/,g')\")",
  "",
  "case `uname` in",
  "    *CYGWIN*|*MINGW*|*MSYS*)",
  "        if command -v cygpath > /dev/null 2>&1; then",
  "            basedir=`cygpath -w \"$basedir\"`",
  "        fi",
  "    ;;",
  "esac",
  "",
  "if [ -z \"$NODE_PATH\" ]; then",
  "  export NODE_PATH=\"<paths>\"",
  "else",
  "  export NODE_PATH=\"<paths>\"",
  "fi",
  "if [ -x \"$basedir/node\" ]; then",
  "  exec \"$basedir/node\"  \"$basedir/<entry>\" \"$@\"",
  "else",
  "  exec node  \"$basedir/<entry>\" \"$@\"",
  "fi",
].join("\n") + "\n";

function launcherInputs(exe: string, packageDir: string, exists: (file: string) => boolean): { digest: string; entry: string } | undefined {
  const launcher = fs.realpathSync(exe);
  if (path.basename(path.dirname(launcher)) !== ".bin" || NODE_FLAGS.some((name) => process.env[name])) return undefined;
  const bytes = fs.readFileSync(launcher);
  if (!isUtf8(bytes)) return undefined;
  const store = virtualStore(packageDir);
  const text = bytes.toString("utf8").replaceAll("\r\n", "\n");
  if (!store) return undefined;
  const node = shimNode(exe, text, exists);
  if (node === undefined) return undefined;
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const name = path.basename(exe).replace(/\.cmd$/i, "");
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[name];
  if (typeof bin !== "string") return undefined;
  const entry = path.resolve(packageDir, bin);
  const relativeEntry = path.relative(packageDir, entry);
  if (path.isAbsolute(relativeEntry) || relativeEntry.split(path.sep).includes("..") || !exists(entry) || !fs.statSync(entry).isFile()) return undefined;
  const resolvedEntry = path.relative(packageDir, fs.realpathSync(entry));
  if (path.isAbsolute(resolvedEntry) || resolvedEntry.split(path.sep).includes("..")) return undefined;
  const normalized: string[] = [];
  for (const line of text.split("\n")) {
    if (/^  export NODE_PATH="[^"\r]*"$/.test(line)) normalized.push('  export NODE_PATH="<paths>"');
    else {
      const call = /^(  exec (?:"\$basedir\/node"|node)  "\$basedir\/)([^"$`\r\n]+)(" "\$@")$/.exec(line);
      if (!call) normalized.push(line);
      else {
        const called = path.resolve(path.dirname(exe), call[2]);
        if (!exists(called) || fs.realpathSync(called) !== fs.realpathSync(entry)) return undefined;
        normalized.push(`${call[1]}<entry>${call[3]}`);
      }
    }
  }
  if (normalized.join("\n") !== PNPM_SHIM) return undefined;
  const known = new Set(pnpmSearchPaths(bin ? path.dirname(path.resolve(packageDir, bin)) : packageDir, store));
  const lines = [node, path.relative(packageDir, entry)];
  for (const [index, line] of text.split("\n").entries()) {
    const assignment = /^( *export NODE_PATH="| *@SET "NODE_PATH=)([^"\r]*)("\r?)$/.exec(line);
    if (!assignment) {
      if (/\bNODE_PATH\s*=/.test(line)) return undefined;
      lines.push(JSON.stringify(normalized[index]));
      continue;
    }
    const [, before, paths, after] = assignment;
    const relative: (string | string[])[] = [];
    for (const entry of paths.split(before.includes("export") ? ":" : ";")) {
      if (entry === "$NODE_PATH" || entry === "%NODE_PATH%") relative.push(entry);
      else if (known.has(entry) && (path.dirname(entry) === packageDir || !entry.startsWith(packageDir + path.sep) || !exists(entry))) {
        relative.push([path.relative(store, entry)]);
      }
      else return undefined;
    }
    lines.push(JSON.stringify([before, relative, after]));
  }
  return { digest: sha(...lines), entry };
}

const isStamps = (value: unknown): value is [string, string][] => Array.isArray(value) && value.every((entry) =>
  Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && typeof entry[1] === "string");

function readStampList(value: unknown): [string, string][] | undefined {
  return decodeStamps(value) ?? (isStamps(value) ? value : undefined);
}

function readProgram(index: string, key: string, needsScript: boolean): { id: string; isolated: Isolated; unchangedSource: () => boolean; unchangedIsolated: () => boolean } | undefined {
  const isoIndex = isoIndexPath(index);
  try {
    const data: unknown = JSON.parse(zstdDecompressBounded(fs.readFileSync(index)).toString("utf8"));
    if (!Array.isArray(data) || data.length !== 6) {
      fs.rmSync(index, { force: true });
      fs.rmSync(isoIndex, { force: true });
      return undefined;
    }
    const [saved, id, rawSourceFiles, rawSourceLinks, isolated, rawGraphDirs] = data;
    const sourceFiles = readStampList(rawSourceFiles);
    const sourceLinks = readStampList(rawSourceLinks);
    if (saved !== key || typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || !sourceFiles?.length || !sourceLinks
      || !Array.isArray(rawGraphDirs) || !rawGraphDirs.every((d): d is string => typeof d === "string")) return undefined;
    const programsRootRaw = path.join(path.dirname(LASTING), "programs", "1");
    const programsRoot = (fs.existsSync(programsRootRaw) ? fs.realpathSync(programsRootRaw) : programsRootRaw) + path.sep;
    if (typeof isolated !== "object" || !isolated || typeof isolated.dir !== "string" || typeof isolated.entry !== "string"
      || (needsScript ? typeof isolated.script !== "string" : isolated.script !== undefined)
      || !isolated.dir.startsWith(programsRoot)
      || !isolated.entry.startsWith(isolated.dir + path.sep)
      || (isolated.script !== undefined && !isolated.script.startsWith(isolated.dir + path.sep))) return undefined;
    if (!fs.statSync(isoIndex, { throwIfNoEntry: false })?.isFile()) return undefined;
    const parsedSourceFiles = parseStamps(sourceFiles);
    const parsedSourceLinks = parseStamps(sourceLinks);
    const sourceDirs = buildSourceDirs(rawGraphDirs, isolated.dir);
    const unchangedSource = () => verifyParsedSourceFiles(parsedSourceFiles, parsedSourceLinks, sourceDirs);
    if (!unchangedSource() || !fs.existsSync(isolated.entry) || (isolated.script !== undefined && !fs.existsSync(isolated.script))) return undefined;
    let parsedIsolated: { files: ParsedStamp[]; links: ParsedStamp[] } | null | undefined;
    const unchangedIsolated = () => {
      if (parsedIsolated === undefined) {
        try {
          const isoData: unknown = JSON.parse(zstdDecompressBounded(fs.readFileSync(isoIndex)).toString("utf8"));
          if (!Array.isArray(isoData) || isoData.length !== 2) { parsedIsolated = null; return false; }
          const isolatedFiles = readStampList(isoData[0]);
          const isolatedLinks = readStampList(isoData[1]);
          if (!isolatedFiles || !isolatedLinks) { parsedIsolated = null; return false; }
          const required = isolated.script !== undefined ? [isolated.entry, isolated.script] : [isolated.entry];
          if (!required.every((file) => isolatedFiles.some(([observed]) => observed === file))) { parsedIsolated = null; return false; }
          parsedIsolated = { files: parseStamps(isolatedFiles), links: parseStamps(isolatedLinks) };
        } catch {
          parsedIsolated = null;
          return false;
        }
      }
      return parsedIsolated !== null && sameParsed(parsedIsolated.files, true) && sameParsed(parsedIsolated.links, false);
    };
    const resolved: Isolated = isolated.script !== undefined
      ? { dir: isolated.dir, entry: isolated.entry, script: isolated.script }
      : { dir: isolated.dir, entry: isolated.entry };
    return { id, isolated: resolved, unchangedSource, unchangedIsolated };
  } catch {
    return undefined;
  }
}

interface ViewManifest {
  id: string;
  expected: string[];
  bytes: number;
  files: [string, string][];
  links: [string, string][];
}

function readViewManifest(view: string): ViewManifest | undefined {
  try {
    const raw: unknown = JSON.parse(zstdDecompressBounded(fs.readFileSync(viewManifestPath(view))).toString("utf8"));
    if (!Array.isArray(raw) || raw.length !== 6 || raw[0] !== "iso-manifest-v1") return undefined;
    const [, id, expected, bytes, rawFiles, rawLinks] = raw;
    const files = readStampList(rawFiles);
    const links = readStampList(rawLinks);
    if (typeof id !== "string" || !Array.isArray(expected) || !expected.every((e) => typeof e === "string")
      || typeof bytes !== "number" || !Number.isFinite(bytes) || !files || !links) return undefined;
    return { id, expected, bytes, files, links };
  } catch {
    return undefined;
  }
}

function packageFileEntry(name: string, target: string | undefined, stamp: string | undefined, digest: string) {
  if (!stamp) throw new InstallationChanged();
  const ownerMode = stamp.split(":")[5];
  return JSON.stringify([name, target, [ownerMode, digest]]);
}

function packageContents(
  root: string,
  pkgName: string,
  observed: (file: string) => boolean,
  observations: Map<string, string>,
  links: Map<string, string>,
  isolated = false,
): string {
  const files: { name: string; file?: string; target?: string }[] = [];
  const signature = createHash("sha256");
  const record = (file: string) => {
    const exists = observed(file);
    signature.update(JSON.stringify([file, observations.get(file), links.get(file)]));
    return exists;
  };
  const walk = (dir: string, ancestors: Set<string>) => {
    record(dir);
    if (isolated && dir !== root && observed(path.join(dir, "node_modules"))) throw new Error("an isolated package has nested ambient modules");
    const real = fs.realpathSync(dir);
    if (ancestors.has(real)) return;
    const parents = new Set(ancestors).add(real);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const isSym = entry.isSymbolicLink();
      const isDir = entry.isDirectory();
      if (!isDir && !isSym && isSkippedToolFile(pkgName, entry.name)) continue;
      const file = path.join(dir, entry.name);
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (isSym) links.set(file, fileStamp(file, false));
      const target = isSym ? fs.readlinkSync(file) : undefined;
      if (!record(file)) files.push({ name: rel, target });
      else if (isDir || (isSym && fs.statSync(file).isDirectory())) {
        files.push({ name: rel + "/", target });
        walk(file, parents);
      } else {
        if (isSym && isSkippedToolFile(pkgName, entry.name)) continue;
        files.push({ name: rel, file, target });
      }
    }
  };
  walk(root, new Set());
  const digest = () => sha(...files.map(({ name: rel, file, target }) =>
    file ? packageFileEntry(rel, target, observations.get(file), hashFileBytes(file)) : JSON.stringify([rel, target, undefined])).sort());
  if (isolated) return digest();
  return cachedPkgDigest(root, signature.digest("hex"), digest);
}

function packageGraph(exe: string, name: string, skipPackages?: readonly string[]) {
  const skipSet = skipPackages?.length ? new Set(skipPackages) : undefined;
  const observations = new Map<string, string>();
  const links = new Map<string, string>();
  const observed = (file: string) => {
    if (!observations.has(file)) observations.set(file, fileStamp(file));
    return observations.get(file) !== "";
  };
  const contents = (root: string, pkgName: string, isolated = false) => packageContents(root, pkgName, observed, observations, links, isolated);
  const observeLocation = (file: string) => {
    const present = observed(file);
    if (present && path.basename(file) !== "package.json" && fs.lstatSync(file).isSymbolicLink()) links.set(file, fileStamp(file, false));
    return present;
  };
  const seen = new Map<string, number>();
  const graph: { dir: string; name: string; version: string; dependencies: [string, number | null][] }[] = [];
  let complete = true;
  const visit = (dir: string): number => {
    const previous = seen.get(dir);
    if (previous !== undefined) return previous;
    const file = path.join(dir, "package.json");
    observed(file);
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof pkg.name !== "string" || !packageName(pkg.name) || typeof pkg.version !== "string") throw new Error(`no ${pkg.name ?? name} with a version is installed at ${dir}`);
    const index = graph.length;
    seen.set(dir, index);
    const dependencies: [string, number | null][] = [];
    graph.push({ name: pkg.name, version: `${pkg.name}@${pkg.version}`, dir, dependencies });
    const required = pkg.dependencies ?? {};
    for (const dependency of Object.keys({ ...required, ...pkg.optionalDependencies, ...pkg.peerDependencies }).sort()) {
      if (!packageName(dependency)) throw new Error(`invalid package dependency ${dependency}`);
      if (skipSet?.has(dependency)) continue;
      const at = packageLocation(dependency, dir, observeLocation);
      if (!at && dependency in required) complete = false;
      dependencies.push([dependency, at ? visit(at) : null]);
    }
    return index;
  };
  observed(exe);
  if (fs.lstatSync(exe).isSymbolicLink()) links.set(exe, fileStamp(exe, false));
  observed(path.dirname(exe));
  const [main, loaded] = packageRoots(exe, name, observeLocation);
  if (!main) throw new Error(`no ${name} with a version is installed beside ${exe} or these tools; run pnpm install`);
  const roots = [visit(main), loaded && visit(loaded)];
  const isolate = (id: string, entry: string, expected: readonly string[], scriptSpec?: { source: string; prefix: string }): Isolated => {
    if (!complete) throw new Error("a declared dependency needs ambient resolution");
    const script = scriptSpec?.source;
    let scriptId: string | undefined;
    if (script) {
      observed(script);
      scriptId = executableDigest(script);
    }
    const cacheDir = path.dirname(LASTING);
    const rawDirectory = path.join(cacheDir, "programs", "1");
    fs.mkdirSync(rawDirectory, { recursive: true });
    const directory = fs.realpathSync(rawDirectory);
    const viewName = id;
    const view = path.join(directory, viewName);
    const privateScriptName = script && scriptSpec && scriptId
      ? `${scriptSpec.prefix}-${scriptId.slice(0, 12)}${path.extname(script)}`
      : undefined;
    const dependencies = graph.map((node, index): [string, number | null][] => node.dependencies.some(([depName]) => depName === node.name) ? node.dependencies : [...node.dependencies, [node.name, index]]);
    acquireViewLease(cacheDir, viewName);
    let builtHere = false;
    let builtPackageFiles: [string, string][] | undefined;
    let builtPackageLinks: [string, string][] | undefined;
    let builtBytes = 0;
    if (!fs.existsSync(view)) {
      const releaseBuild = acquireProgramLock(path.join(locksDir(cacheDir), `build-${viewName}.lock`), view);
      try {
        if (!fs.existsSync(view)) {
          const staged = fs.mkdtempSync(path.join(directory, ".building-"));
          const stagedFiles = new Map<string, string>();
          const stagedLinks = new Map<string, string>();
          try {
            let totalBytes = 0;
            let anyDirSymlink = false;
            for (const [index, { dir, name: pkgName }] of graph.entries()) {
              const target = path.join(staged, "packages", String(index));
              const finalRoot = path.join(view, "packages", String(index));
              const entries: string[] = [];
              const pendingFileSymlinks: { dstFile: string; finalFile: string; rel: string; linkTarget: string }[] = [];
              let sawDirSymlink = false;
              const copyWalk = (srcDir: string, dstDir: string, finalDir: string, ancestors: Set<string>) => {
                fs.mkdirSync(dstDir, { recursive: true });
                const real = fs.realpathSync(srcDir);
                if (ancestors.has(real)) return;
                const parents = new Set(ancestors).add(real);
                for (const item of fs.readdirSync(srcDir, { withFileTypes: true })) {
                  if (item.name === "node_modules" || item.name === ".git") continue;
                  const isSym = item.isSymbolicLink();
                  const isDir = item.isDirectory();
                  if (!isDir && !isSym && isSkippedToolFile(pkgName, item.name)) continue;
                  const srcFile = path.join(srcDir, item.name);
                  const dstFile = path.join(dstDir, item.name);
                  const finalFile = path.join(finalDir, item.name);
                  const rel = path.relative(dir, srcFile).split(path.sep).join("/");
                  if (isSym) {
                    const linkTarget = fs.readlinkSync(srcFile);
                    const resolved = fs.realpathSync(srcFile);
                    const resolvedRel = path.relative(dir, resolved);
                    if (path.isAbsolute(linkTarget) || path.isAbsolute(resolvedRel) || resolvedRel.split(path.sep).includes("..")) throw new Error("a package link escapes its isolated installation");
                    const linksDirectory = fs.statSync(srcFile).isDirectory();
                    if (!linksDirectory && isSkippedToolFile(pkgName, item.name)) continue;
                    fs.symlinkSync(linkTarget, dstFile);
                    stagedLinks.set(finalFile, fileStamp(dstFile, false));
                    if (linksDirectory) sawDirSymlink = true;
                    else pendingFileSymlinks.push({ dstFile, finalFile, rel, linkTarget });
                    continue;
                  }
                  if (isDir) {
                    entries.push(JSON.stringify([rel + "/", undefined, undefined]));
                    copyWalk(srcFile, dstFile, finalFile, parents);
                    stagedFiles.set(finalFile, fileStamp(dstFile));
                  } else {
                    const srcStat = fs.statSync(srcFile);
                    const bytes = fs.readFileSync(srcFile);
                    totalBytes += bytes.byteLength;
                    fs.writeFileSync(dstFile, bytes, { mode: srcStat.mode & 0o777 });
                    const copied = fileStamp(dstFile);
                    entries.push(packageFileEntry(rel, undefined, copied, createHash("sha256").update(bytes).digest("hex")));
                    stagedFiles.set(finalFile, copied);
                  }
                }
              };
              copyWalk(dir, target, finalRoot, new Set());
              for (const { dstFile, finalFile, rel, linkTarget } of pendingFileSymlinks) {
                const copied = fileStamp(dstFile);
                entries.push(packageFileEntry(rel, linkTarget, copied, hashFileBytes(dstFile)));
                stagedFiles.set(finalFile, copied);
              }
              if (!sawDirSymlink && sha(...entries.sort()) !== expected[index]) throw new Error("an isolated package differs from its source");
              if (sawDirSymlink) anyDirSymlink = true;
              const modules = path.join(target, "node_modules");
              fs.mkdirSync(modules);
              stagedFiles.set(finalRoot, fileStamp(target));
              for (const [depName, dependency] of dependencies[index]) if (dependency !== null) {
                const link = path.join(modules, depName);
                fs.mkdirSync(path.dirname(link), { recursive: true });
                fs.symlinkSync(path.relative(path.dirname(link), path.join(staged, "packages", String(dependency))), link, "dir");
              }
            }
            fs.writeFileSync(path.join(staged, "package.json"), '{"type":"module"}');
            if (privateScriptName && script) fs.writeFileSync(path.join(staged, privateScriptName), fs.readFileSync(script));
            const loadedIdx = roots[1] ?? roots[0];
            const link = path.join(staged, "node_modules", name);
            fs.mkdirSync(path.dirname(link), { recursive: true });
            fs.symlinkSync(path.relative(path.dirname(link), path.join(staged, "packages", String(loadedIdx))), link, "dir");
            if (!verifyObservedFiles(observations, links, graph, staged)) throw new InstallationChanged();
            try {
              fs.renameSync(staged, view);
              builtHere = !anyDirSymlink;
              builtBytes = totalBytes;
              builtPackageFiles = [...stagedFiles];
              builtPackageLinks = [...stagedLinks];
            } catch (error) { if (!fs.existsSync(view)) throw error; }
          } finally { fs.rmSync(staged, { recursive: true, force: true }); }
        }
      } finally {
        releaseBuild?.();
      }
    }
    const modulesMatch = (dir: string, names: string[]) => {
      observeLocation(dir);
      const first = [...new Set(names.map((n) => n.split("/")[0]))].sort();
      if (JSON.stringify(fs.readdirSync(dir).sort()) !== JSON.stringify(first)) throw new Error("an isolated installation has undeclared modules");
      for (const scope of first.filter((n) => n.startsWith("@"))) {
        const scoped = path.join(dir, scope);
        observeLocation(scoped);
        const expectedScoped = names.filter((n) => n.startsWith(scope + "/")).map((n) => n.slice(scope.length + 1)).sort();
        if (JSON.stringify(fs.readdirSync(scoped).sort()) !== JSON.stringify(expectedScoped)) throw new Error("an isolated installation has undeclared scoped modules");
      }
    };
    let manifestVerified = false;
    if (builtHere && builtPackageFiles && builtPackageLinks) {
      // Refresh top package dir stamps post-rename (in case a filesystem bumps dir ctime) and verify inner stamps.
      const refreshedFiles: [string, string][] = builtPackageFiles.map(([file, st]) =>
        path.dirname(file) === path.join(view, "packages") ? [file, fileStamp(file)] : [file, st]);
      if (sameParsed(parseStamps(refreshedFiles), true) && sameParsed(parseStamps(builtPackageLinks), false)) {
        for (const [f, st] of refreshedFiles) observations.set(f, st);
        for (const [f, st] of builtPackageLinks) links.set(f, st);
        manifestVerified = true;
        try {
          writeWhole(viewManifestPath(view), zstdFast(JSON.stringify(["iso-manifest-v1", id, expected, builtBytes, encodeStamps(refreshedFiles), encodeStamps(builtPackageLinks)])));
        } catch { /* optional manifest */ }
      }
    } else {
      const existing = readViewManifest(view);
      if (existing && existing.id === id && existing.expected.length === expected.length
        && existing.expected.every((hash, i) => hash === expected[i])
        && sameParsed(parseStamps(existing.files), true) && sameParsed(parseStamps(existing.links), false)) {
        for (const [f, st] of existing.files) observations.set(f, st);
        for (const [f, st] of existing.links) links.set(f, st);
        manifestVerified = true;
      }
    }
    const verifiedPkgFiles: [string, string][] = [];
    const verifiedPkgLinks: [string, string][] = [];
    let verifiedBytes = 0;
    for (const [index, { name: pkgName }] of graph.entries()) {
      const target = path.join(view, "packages", String(index));
      if (!manifestVerified) {
        const beforeFiles = new Set(observations.keys());
        const beforeLinks = new Set(links.keys());
        if (contents(target, pkgName, true) !== expected[index]) throw new Error("an isolated package differs from its source");
        for (const [f, st] of observations) if (!beforeFiles.has(f)) {
          verifiedPkgFiles.push([f, st]);
          const parts = st.split(":");
          if (parts.length === 6) verifiedBytes += Number(parts[2]) || 0;
        }
        for (const [f, st] of links) if (!beforeLinks.has(f)) verifiedPkgLinks.push([f, st]);
      }
      const modules = path.join(target, "node_modules");
      modulesMatch(modules, dependencies[index].filter(([, dependency]) => dependency !== null).map(([depName]) => depName));
      for (const [depName, dependency] of dependencies[index]) if (dependency !== null) {
        const link = path.join(modules, depName);
        if (!observeLocation(link) || fs.realpathSync(link) !== path.join(view, "packages", String(dependency))) throw new Error("an isolated dependency differs from its source");
      }
    }
    if (!manifestVerified && verifiedPkgFiles.length) {
      try {
        writeWhole(viewManifestPath(view), zstdFast(JSON.stringify(["iso-manifest-v1", id, expected, verifiedBytes, encodeStamps(verifiedPkgFiles), encodeStamps(verifiedPkgLinks)])));
      } catch { /* optional manifest */ }
    }
    const privateScript = privateScriptName ? path.join(view, privateScriptName) : undefined;
    if (privateScript && script && scriptId) {
      const existingScriptOk = fs.existsSync(privateScript) && hashFileBytes(privateScript) === scriptId;
      if (!existingScriptOk) writeOnceAtomic(privateScript, fs.readFileSync(script), scriptId);
    }
    const privateEntry = path.join(view, "packages", String(roots[0]), path.relative(main, entry));
    if (!observeLocation(privateEntry) || path.relative(path.join(view, "packages", String(roots[0])), fs.realpathSync(privateEntry)).split(path.sep).includes("..")
      || hashFileBytes(privateEntry) !== executableDigest(entry)) throw new Error("an isolated entry differs from its source");
    for (const file of [...privateScript ? [privateScript] : [], path.join(view, "package.json"), path.join(view, "node_modules", name)]) observeLocation(file);
    if (privateScript && hashFileBytes(privateScript) !== scriptId) throw new Error("an isolated runner differs from its source");
    if (fs.readFileSync(path.join(view, "package.json"), "utf8") !== '{"type":"module"}') throw new Error("an isolated runner has a different module format");
    modulesMatch(path.join(view, "node_modules"), [name]);
    const loadedLink = path.join(view, "node_modules", name);
    if (fs.realpathSync(loadedLink) !== path.join(view, "packages", String(roots[1] ?? roots[0]))) throw new Error("an isolated runner resolves a different package");
    for (let parent = path.dirname(view); ; parent = path.dirname(parent)) {
      if (observeLocation(path.join(parent, "node_modules"))) throw new Error("an isolated installation has ambient modules");
      if (parent === path.dirname(parent)) break;
    }
    if (observeLocation(path.join(view, "packages", "node_modules"))) throw new Error("isolated packages have ambient modules");
    if (!verifyObservedFiles(observations, links, graph, view)) throw new InstallationChanged();
    return privateScript ? { dir: view, entry: privateEntry, script: privateScript } : { dir: view, entry: privateEntry };
  };
  const unchanged = () => sameFiles(observations, links);
  return { graph, roots, main, contents, observeLocation, isolate, files: observations, links, unchanged };
}

export function installedPackages(exe: string, name: string): string[] {
  const scope = checking.getStore();
  const cacheKey = `${name}\0${exe}`;
  const inCheck = scope?.installedPackages.get(cacheKey);
  if (inCheck) return inCheck;
  const exeStamp = fileStamp(exe);
  const { value, keep } = lasting(`installed-packages ${name} ${exe}`, [exe], exeStamp);
  if (value !== undefined) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.length === 3 && isStamps(parsed[0]) && isStamps(parsed[1])
        && Array.isArray(parsed[2]) && parsed[2].every((v) => typeof v === "string")
        && sameFiles(parsed[0], parsed[1])) {
        scope?.installedPackages.set(cacheKey, parsed[2]);
        return parsed[2];
      }
    } catch { /* recompute below */ }
  }
  const graph = packageGraph(exe, name);
  const versions = graph.graph.map((p) => p.version).sort();
  if (exeStamp && graph.unchanged()) {
    keep(JSON.stringify([[...graph.files], [...graph.links], versions]));
  }
  scope?.installedPackages.set(cacheKey, versions);
  return versions;
}

const MAX_LATEST_PROGRAMS = 8;
const MAX_CACHED_VIEWS = 6;
const MAX_PROGRAMS_BYTES = 256 * 2 ** 20;
const MAX_CACHED_INSTALLATIONS = 24;
const VIEW_RECENT_GRACE_MS = 2 * 60 * 1000;
let prunedViews = false;

function viewByteSize(viewDir: string): number {
  const manifest = readViewManifest(viewDir);
  if (manifest) return manifest.bytes;
  let total = 0;
  const stack = [viewDir];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat) total += stat.size;
      }
    }
  }
  return total;
}

function resolvedNodeForShim(exe: string): string {
  const commandPath = process.env.PATH ?? "";
  if (process.platform === "win32") return commandPath;
  const executable = (file: string) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  };
  const adjacent = path.join(path.dirname(exe), "node");
  if (executable(adjacent)) return `adjacent:${fs.realpathSync(adjacent)}`;
  for (const dir of commandPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) return `relative:${commandPath}`;
    const candidate = path.join(dir, "node");
    if (executable(candidate)) return `path:${fs.realpathSync(candidate)}`;
  }
  return "";
}

function touchIfStale(target: string, maxAgeMs = USE_TOUCH_MS) {
  try {
    const now = Date.now();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && now - stat.mtimeMs > maxAgeMs) fs.utimesSync(target, new Date(now), new Date(now));
  } catch { /* optional touch */ }
}

function activeLeasedViews(cacheDir: string, excludePid?: number): Set<string> {
  const leased = new Set<string>();
  const dir = leasesDir(cacheDir);
  if (!fs.existsSync(dir)) return leased;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const match = /^(.+)\.(\d+)$/.exec(entry.name);
    if (!entry.isFile() || !match) {
      fs.rmSync(full, { recursive: true, force: true });
      continue;
    }
    const pid = Number(match[2]);
    if (isPidAlive(pid)) {
      if (pid !== excludePid) leased.add(match[1]);
    } else {
      fs.rmSync(full, { force: true });
    }
  }
  return leased;
}

function pruneOrphanedIsoIndices(installationsDir: string) {
  if (!fs.existsSync(installationsDir)) return;
  const names = new Set(fs.readdirSync(installationsDir));
  for (const file of names) {
    if (file.endsWith(".iso.zst") && !names.has(file.slice(0, -".iso.zst".length) + ".json.zst")) {
      fs.rmSync(path.join(installationsDir, file), { force: true });
    }
  }
}

export function lockPidOf(raw: string): number {
  const text = raw.trim();
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

export function prunePrograms(programsDir: string, keepViews: ReadonlySet<string>, cacheDir: string) {
  let release: (() => void) | number | undefined;
  try {
    const lockRoot = locksDir(cacheDir);
    fs.mkdirSync(lockRoot, { recursive: true });
    release = tryLock(path.join(lockRoot, "prune.lock"));
    if (typeof release === "number") return;
    const now = Date.now();
    const expired = now - 30 * 24 * 60 * 60 * 1000;
    const recentGrace = now - VIEW_RECENT_GRACE_MS;
    const leased = activeLeasedViews(cacheDir);
    const programsParent = path.dirname(programsDir);
    if (fs.existsSync(programsParent)) {
      for (const entry of fs.readdirSync(programsParent, { withFileTypes: true })) {
        if (!entry.name.startsWith(".corrupt-")) continue;
        const full = path.join(programsParent, entry.name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat && now - stat.mtimeMs > 60_000) fs.rmSync(full, { recursive: true, force: true });
      }
    }
    if (fs.existsSync(lockRoot)) {
      for (const entry of fs.readdirSync(lockRoot, { withFileTypes: true })) {
        if (entry.name === "prune.lock" || !entry.name.endsWith(".lock")) continue;
        const full = path.join(lockRoot, entry.name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat || stat.mtimeMs >= recentGrace) continue;
        try {
          const pid = lockPidOf(fs.readFileSync(full, "utf8"));
          if (!isPidAlive(pid)) fs.rmSync(full, { force: true });
        } catch {
          fs.rmSync(full, { force: true });
        }
      }
    }
    if (fs.existsSync(programsDir)) {
      const views: { path: string; mtimeMs: number; keep: boolean; bytes: number }[] = [];
      for (const entry of fs.readdirSync(programsDir, { withFileTypes: true })) {
        const full = path.join(programsDir, entry.name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat) continue;
        if (entry.name.startsWith(".building-")) {
          if (stat.mtimeMs < recentGrace) fs.rmSync(full, { recursive: true, force: true });
        } else if (entry.isDirectory()) {
          views.push({ path: full, mtimeMs: stat.mtimeMs, keep: keepViews.has(entry.name) || leased.has(entry.name), bytes: 0 });
        } else {
          fs.rmSync(full, { recursive: true, force: true });
        }
      }
      views.sort((a, b) => b.mtimeMs - a.mtimeMs);
      let totalBytes = 0;
      if (views.length > 2) {
        for (const view of views) {
          view.bytes = viewByteSize(view.path);
          totalBytes += view.bytes;
        }
      }
      for (let index = views.length - 1; index >= 0; index--) {
        const view = views[index]!;
        const overCount = index >= MAX_CACHED_VIEWS;
        const overBytes = totalBytes > MAX_PROGRAMS_BYTES;
        if (!view.keep && (view.mtimeMs < expired || ((overCount || overBytes) && view.mtimeMs < recentGrace))) {
          fs.rmSync(view.path, { recursive: true, force: true });
          totalBytes -= view.bytes;
        }
      }
    }
    for (const entry of fs.readdirSync(cacheDir, { withFileTypes: true })) {
      if (entry.isFile() && /^installed-(?:[a-f0-9]{24}|lsc|quint|quint-host)\.json\.zst$/.test(entry.name)) {
        fs.rmSync(path.join(cacheDir, entry.name), { force: true });
      }
    }
    pruneOrphanedIsoIndices(path.join(cacheDir, "installations"));
  } finally {
    if (typeof release === "function") release();
  }
}

let programSource: string | undefined;
const programMeta = new WeakMap<Program, { index: string; viewDir: string; cacheDir: string; latestKey: string; unchangedSource: () => boolean }>();
export function installedProgram(root: string, tool: keyof typeof TOOL_PACKAGES): Program | undefined {
  const scope = checking.getStore();
  const key = `${tool}\0${path.resolve(root)}`;
  if (scope?.programs.has(key)) return scope.programs.get(key);
  const exe = findBin(tool, root);
  if (!exe) {
    scope?.programs.set(key, undefined);
    return undefined;
  }
  const scriptSource = toolScriptPath(tool);
  const needsScript = tool === "quint" || fs.existsSync(scriptSource);
  const scriptDigest = needsScript ? executableDigest(scriptSource) : "";
  const latestKey = `${tool}\0${exe}\0${scriptDigest}`;
  let previous = latest.get(latestKey);
  if (!previous || !previous.unchanged()) {
    const searchPath = process.env.NODE_PATH;
    const commandPath = process.env.PATH;
    const resolvedNode = resolvedNodeForShim(exe);
    const nodeOptions = nodeFlags();
    const indexKey = sha("install-v5", tool, programSource ??= code([`cache${ext}`, `installed${ext}`, `run${ext}`]), scriptDigest, import.meta.dirname, path.resolve(exe), searchPath ?? "", resolvedNode, nodeOptions ?? "", process.execPath, process.version, process.platform, process.arch);
    const name = `installed-${indexKey.slice(0, 24)}.json.zst`;
    const cacheDir = path.dirname(LASTING);
    const directory = path.join(cacheDir, "installations");
    const index = path.join(directory, name);
    const isoIndex = isoIndexPath(index);
    let installed: { id: string; isolated: Isolated; unchangedSource: () => boolean; unchangedIsolated: () => boolean } | undefined = isUnsure() || previous ? undefined : readProgram(index, indexKey, needsScript);
    const rememberLatest = (entry: Program) => {
      if (!latest.has(latestKey) && latest.size >= MAX_LATEST_PROGRAMS) latest.delete(latest.keys().next().value!);
      latest.delete(latestKey);
      latest.set(latestKey, entry);
      return entry;
    };
    const cleanup = (isolated?: Isolated) => {
      const keepViews = new Set<string>();
      for (const item of latest.values()) if (item.isolated) keepViews.add(path.basename(item.isolated.dir));
      if (isolated) {
        const viewName = path.basename(isolated.dir);
        keepViews.add(viewName);
        acquireViewLease(cacheDir, viewName);
        touchIfStale(isolated.dir);
      }
      touchIfStale(index);
      touchIfStale(isoIndex);
      if (prunedViews) return;
      prunedViews = true;
      try {
        pruneCache(directory, new Set([name]), (file) => /^installed-[a-f0-9]{24}\.json\.zst$/.test(file), MAX_CACHED_INSTALLATIONS);
        prunePrograms(path.join(cacheDir, "programs", "1"), keepViews, cacheDir);
      } catch { /* optional cache cleanup */ }
    };
    if (!installed) {
      const spec = TOOL_PACKAGES[tool];
      const inventory = packageGraph(exe, spec.pkg, spec.skipPackages);
      const { graph, roots, main, contents, observeLocation, isolate, files, links, unchanged } = inventory;
      try {
        const launcher = launcherInputs(exe, main, observeLocation);
        if (launcher) {
          const expected = graph.map(({ dir, name: pkgName }) => contents(dir, pkgName));
          const sourceFileKeys = new Set(files.keys());
          const sourceLinkKeys = new Set(links.keys());
          const nodeMajor = process.versions.node.split(".")[0];
          const id = sha("view-v2", launcher.digest, JSON.stringify([roots, graph.map(({ version, dependencies }, index) => [version, expected[index], dependencies])]), `node@${nodeMajor}:${process.platform}:${process.arch}`);
          const isolated = isolate(id, launcher.entry, expected, needsScript ? { source: scriptSource, prefix: toolScriptName(tool) } : undefined);
          const sourceFilesSnapshot: [string, string][] = [...files].filter(([f]) => sourceFileKeys.has(f));
          const sourceLinksSnapshot: [string, string][] = [...links].filter(([f]) => sourceLinkKeys.has(f));
          const isolatedFiles = [...files].filter(([f]) => !sourceFileKeys.has(f));
          const isolatedLinks = [...links].filter(([f]) => !sourceLinkKeys.has(f));
          const parsedSourceFiles = parseStamps(sourceFilesSnapshot);
          const parsedSourceLinks = parseStamps(sourceLinksSnapshot);
          const parsedIsolatedFiles = parseStamps(isolatedFiles);
          const parsedIsolatedLinks = parseStamps(isolatedLinks);
          const graphDirs = graph.map((node) => node.dir);
          const sourceDirs = buildSourceDirs(graphDirs, isolated.dir);
          installed = {
            id,
            isolated,
            unchangedSource: () => verifyParsedSourceFiles(parsedSourceFiles, parsedSourceLinks, sourceDirs),
            unchangedIsolated: () => sameParsed(parsedIsolatedFiles, true) && sameParsed(parsedIsolatedLinks, false),
          };
          if (!isUnsure()) {
            try {
              writeWhole(isoIndex, zstdFast(JSON.stringify([encodeStamps(isolatedFiles), encodeStamps(isolatedLinks)])));
              writeWhole(index, zstdFast(JSON.stringify([indexKey, id, encodeStamps(sourceFilesSnapshot), encodeStamps(sourceLinksSnapshot), isolated, graphDirs])));
              cleanup(isolated);
            } catch { /* optional cache */ }
          }
        }
      } catch (error) { if (error instanceof InstallationChanged) throw error; }
      if (installed) {
        let isolatedChecked = false;
        const { unchangedSource, unchangedIsolated } = installed;
        const stable = () => process.env.NODE_PATH === searchPath && nodeFlags() === nodeOptions && resolvedNodeForShim(exe) === resolvedNode
          && unchangedSource() && (!isolatedChecked || unchangedIsolated());
        const verifyIsolated = () => { isolatedChecked = true; return unchangedIsolated(); };
        previous = rememberLatest({ exe, id: installed.id, isolated: installed.isolated, unchanged: stable, verifyIsolated });
        programMeta.set(previous, { index, viewDir: installed.isolated.dir, cacheDir, latestKey, unchangedSource });
      } else {
        const stable = () => process.env.NODE_PATH === searchPath && nodeFlags() === nodeOptions && process.env.PATH === commandPath && unchanged();
        previous = rememberLatest({ exe, id: undefined, unchanged: stable });
      }
    } else {
      acquireViewLease(cacheDir, path.basename(installed.isolated.dir));
      let isolatedChecked = false;
      const { unchangedSource, unchangedIsolated } = installed;
      const verifyIsolated = () => { isolatedChecked = true; return unchangedIsolated(); };
      previous = rememberLatest({
        exe,
        id: installed.id,
        isolated: installed.isolated,
        unchanged: () => process.env.NODE_PATH === searchPath && resolvedNodeForShim(exe) === resolvedNode && nodeFlags() === nodeOptions
          && unchangedSource() && (!isolatedChecked || unchangedIsolated()),
        verifyIsolated,
      });
      programMeta.set(previous, { index, viewDir: installed.isolated.dir, cacheDir, latestKey, unchangedSource });
    }
  }
  const program: Program = { ...previous, unchanged: () => findBin(tool, root) === exe && previous.unchanged() };
  const meta = programMeta.get(previous);
  if (meta) programMeta.set(program, meta);
  scope?.programs.set(key, program);
  return program;
}

export function verifyIsolatedProgram(program: Program): boolean {
  if (!program.verifyIsolated) return true;
  const check = checking.getStore();
  const script = program.isolated?.script;
  const current = script ? fileStamp(script) : "";
  if (script && !current) return false;
  if (check?.isolatedVerified.has(program)) return check.isolatedVerified.get(program) === current;
  const meta = programMeta.get(program);
  if (meta) {
    acquireViewLease(meta.cacheDir, path.basename(meta.viewDir));
    touchIfStale(meta.viewDir);
    touchIfStale(meta.index);
    touchIfStale(isoIndexPath(meta.index));
  }
  if (!program.verifyIsolated()) return false;
  check?.isolatedVerified.set(program, current);
  return true;
}

export function recoverIsolatedProgram(root: string, tool: keyof typeof TOOL_PACKAGES, current: Program): Program | undefined {
  const meta = programMeta.get(current);
  if (!meta || findBin(tool, root) !== current.exe || !meta.unchangedSource()) {
    stableInstallation(false);
    throw new InstallationChanged();
  }
  const scope = checking.getStore();
  const key = `${tool}\0${path.resolve(root)}`;
  scope?.programs.delete(key);
  scope?.isolatedVerified.delete(current);
  const lockRoot = locksDir(meta.cacheDir);
  fs.mkdirSync(lockRoot, { recursive: true });
  const releasePrune = tryLock(path.join(lockRoot, "prune.lock"));
  try {
    const refreshed = installedProgram(root, tool);
    if (refreshed?.exe !== current.exe || (refreshed.id && refreshed.id !== current.id) || !meta.unchangedSource()) {
      stableInstallation(false);
      throw new InstallationChanged();
    }
    if (refreshed.isolated && verifyIsolatedProgram(refreshed)) return refreshed;
    if (typeof releasePrune !== "function" || activeLeasedViews(meta.cacheDir, process.pid).has(path.basename(meta.viewDir))) return refreshed;
    fs.rmSync(meta.index, { force: true });
    fs.rmSync(isoIndexPath(meta.index), { force: true });
    const quarantine = path.join(path.dirname(path.dirname(meta.viewDir)), `.corrupt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      fs.renameSync(meta.viewDir, quarantine);
      fs.rmSync(quarantine, { recursive: true, force: true });
    } catch { /* already moved or removed */ }
  } finally {
    if (typeof releasePrune === "function") releasePrune();
  }
  latest.delete(meta.latestKey);
  scope?.programs.delete(key);
  return installedProgram(root, tool);
}

export function evaluatorForCheck(root: string): Evaluator | undefined {
  return checkEvaluator(root);
}

export function stableInstallation(same: boolean) {
  const scope = checking.getStore();
  if (!same && scope) scope.changed = true;
  return same;
}

/**
 * What is read of Dafny once for its installation as it is now: its launchers and its assemblies. A
 * process that outlives a reinstall, as `watch` does, reads it again. A value `kept` refuses is read again next time.
 */
function perDafny<T>(read: (inst: DafnyInstall | undefined) => Promise<T>, kept: (value: T) => boolean = () => true): () => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return () => {
    const inst = installation();
    if (!inst.files) return read(undefined);
    let value = known.get(inst.at);
    if (!value) known.set(inst.at, value = read(inst).then((v) => { if (!kept(v)) known.delete(inst.at); return v; }, (e) => { known.delete(inst.at); throw e; }));
    return value;
  };
}

/** The version of Dafny on the PATH, or why it could not be read: asked of Dafny only when its installation changed. */
export const dafnyVersion = perDafny(readDafnyVersion, (r) => !r.problem);

/** The verifier's version, launchers, managed assemblies, and any separately installed .NET host, by their bytes; read again while its version could not be. */
export const dafnyIdentity = perDafny(readDafnyIdentity, (identity) => identity.version !== undefined);

class VersionUnsaid extends Error {}
/**
 * Dafny, told apart by its installation and the solver it is given. A Dafny that could not say its version, as a busy
 * machine can make it, has no identity in this check, rather than another one that names no version.
 */
export const verifierIdentity = perCheck(async () => {
  const [dafny, z3] = await Promise.all([dafnyIdentity(), solver()]);
  if (dafny.version === undefined) throw new VersionUnsaid(`Dafny did not say its version; check again. ${NEEDS_DAFNY}`);
  return JSON.stringify({ dafny, z3: `${z3.version}:${executableDigest(z3.path)}`, platform: `${process.platform}:${process.arch}` });
});
export function dafnyLauncher() {
  const now = installation();
  return now.files ? now.launchers[0] : (findDafny() ?? "dafny");
}

export const solver = perCheck(() => resolveSolver((at) => {
  const check = checking.getStore();
  if (check) check.solverAt = at;
}));

const ext = path.extname(import.meta.filename);
/** A tool's imports of other tools that run with it, as it starts or once it asks for them: `import type` and `export type` load nothing. */
const IMPORT = /(?:^(?:import\s+(?!type\b)(?:[^;"']*?\bfrom\s+)?|export\s+(?!type\b)[^;"']*?\bfrom\s+)|\bimport\(\s*)(["'])(\.\.?\/[^"'\n$]+)\1/gm;
/** The tools' directories: their commands, the generator, and what a project's tests, stories and design tokens load of them. */
const TOOL_DIRS = ["", "gen", "testing", "stories", "design"];
/**
 * The declarations of run.ts that only find, schedule, watch and stop programs: a run stopped is never kept, and the
 * program a run used is in its key (action.ts), so none of them changes what a kept run holds. Any other declaration,
 * a new one included, is part of the code that decides it (`answeringCode`).
 */
const SCHEDULING = new Set(["TOOL_TIMEOUT", "WATCH", "ACCOUNTING_TIMEOUT", "onPath", "cachedDafnyDir", "findDafny", "writeWhole", "tryLock", "findBin", "localBin", "bin",
  "seconds", "psArgs", "processTable", "processes", "readCounters", "startedBy", "darwinCpu", "linuxTicksPerSecond", "cpuCounters", "CpuReading",
  "toolCpuSeconds", "CpuRetry", "CpuWatcher", "watched", "watchTimer", "polling", "watchCpu", "signal", "ending", "endAll", "endsWithTheCheck",
  "startAttached", "stopAttached", "Priority", "SLOTS", "withProgramCapacity", "memoryKey", "busy", "waiting", "abortedTables", "waitForSlot", "releaseSlot", "inSlot", "startGroup", "runDriver", "NEEDS_DAFNY", "run",
  "KEPT_IDLE", "IDLE_GRACE", "trimming", "trimIdle", "heavyJobs", "maxHeavy",
  "SlotOptions", "SlotWaiter", "LEAF_TOOLS", "globalSlots", "registerActivePeer", "activePeerCount", "hasGlobalWaiter", "totalWaiting", "pumpWaiters", "envKeyFor", "isPidAlive"]);
const DECLARES = new Set(["export", "declare", "async", "function", "const", "let", "var", "class", "interface", "type", "enum", "import"]);
/** A script's code, named as `loadTools` names it, without the top-level declarations `left` names. */
function codeWithout(text: string, left: ReadonlySet<string>) {
  const tokens = tokenize(text);
  if (!tokens) return sha(text);
  let kept = true;
  return sha(...tokens.flatMap((t, i) => {
    if (!t.depth && (t.fresh || !i) && DECLARES.has(t.text)) kept = !left.has(tokens.slice(i).find((next) => !DECLARES.has(next.text))?.text ?? "");
    return kept ? [`${t.fresh ? "\n" : ""}${t.text}`] : [];
  }));
}
let answeringCodeMemo: { stamp: string; value: string } | undefined;
/** The code that decides what a kept run of a tool holds, as `ANSWERS` versions it (action.ts): all of action.ts and run.ts but `SCHEDULING`. */
export const answeringCode = () => {
  const actionFile = path.join(import.meta.dirname, `action${ext}`);
  const runFile = path.join(import.meta.dirname, `run${ext}`);
  const currentStamp = `${fileStamp(actionFile)}\0${fileStamp(runFile)}`;
  if (answeringCodeMemo?.stamp === currentStamp) return answeringCodeMemo.value;
  const value = sha(...([[actionFile, new Set<string>()], [runFile, SCHEDULING]] as const)
    .map(([f, left]) => codeWithout(fs.readFileSync(f, "utf8"), left)));
  answeringCodeMemo = { stamp: currentStamp, value };
  return value;
};

/**
 * The tools' own scripts, as source or as built: `TOOL_DIRS`, never the projects below them (examples, Studio, the
 * tools' own tests), whose checks rewrite their gen/ while this one reads, and every script they import. Read once, as
 * this process loads them, so that a key names the code that runs, however the files change after. A script is named
 * by its tokens and the line breaks between them, which decide what it does, and not by its comments or indentation,
 * so that rewording a comment runs nothing again; that name is remembered across processes while the file is
 * unchanged, from before it was read.
 */
function loadTools() {
  const tools = new Map<string, { code: string; imports: string[] }>();
  let unsure = false;
  const load = (f: string) => {
    if (tools.has(f)) return;
    const file = path.join(import.meta.dirname, f);
    const stat = fs.statSync(file, { bigint: true });
    if (Number(stat.ctimeNs) / 1e6 >= performance.timeOrigin) unsure = true;
    const { value, keep } = lasting(`tool-meta ${file}`, [file], formatStamp(stat));
    if (value !== undefined) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string"
          && Array.isArray(parsed[1]) && parsed[1].every((item) => typeof item === "string")) {
          tools.set(f, { code: parsed[0], imports: parsed[1] });
          parsed[1].forEach(load);
          return;
        }
      } catch { /* re-read below */ }
    }
    const text = fs.readFileSync(file, "utf8");
    const imports = [...text.matchAll(IMPORT)].map(([, , to]) => path.join(path.dirname(f), to.replace(/\.ts$/, ext)));
    const codeHash = sha(...tokenize(text)?.map((t) => `${t.fresh ? "\n" : ""}${t.text}`) ?? [text]);
    keep(JSON.stringify([codeHash, imports]));
    tools.set(f, { code: codeHash, imports });
    imports.forEach(load);
  };
  for (const dir of TOOL_DIRS) {
    const full = path.join(import.meta.dirname, dir);
    if (fs.statSync(full).ctimeMs >= performance.timeOrigin) unsure = true;
    for (const f of fs.readdirSync(full).map((name) => path.join(dir, name))
      .filter((name) => name.endsWith(ext) && name !== `selftest${ext}` && name !== `remote-cache${ext}`).sort()) load(f);
  }
  return { tools, unsure };
}
const { tools, unsure } = loadTools();
export const isUnsure = () => unsure;
/** The code of these scripts, by their names and tokens. */
const code = (files: string[]) => sha(...files.sort().map((f) => `${f}\0${tools.get(f)?.code}`)).slice(0, 12);
/** Every tool's script, where it is: a page that runs one of them may run any (explore.ts, `pageInputs`). */
export const toolScripts = () => [...tools.keys()].map((f) => path.join(import.meta.dirname, f));
/**
 * The same tools in their other build, which a page may reach instead of the copy that runs: the package's bin and
 * exports run the built one while a checkout runs the source. Its scripts are the tools, not page code, and are never
 * followed. The build may be stale or hold other code, in Vibestack's own package (`src/` and `dist/`) as in a project
 * that vendors the tools (`vibestack/`, built into its own `dist/`), so a page that reaches it reads all of it: `digest`
 * gives its bytes, or undefined for a build that is gone or holds anything but files and directories.
 */
export function otherToolBuild(): { scripts: Set<string>; digest: () => string | undefined } | undefined {
  const root = path.dirname(import.meta.dirname);
  const layer = path.basename(import.meta.dirname);
  if (layer !== "src" && layer !== "dist" && layer !== "vibestack") return undefined;
  try {
    if (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name !== "vibestack") return undefined;
  } catch {
    return undefined;
  }
  const isDirectory = (dir: string) => !!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  const source = layer === "dist" ? ["src", "vibestack"].find((dir) => isDirectory(path.join(root, dir))) : layer;
  if (!source) return undefined;
  const dir = path.join(root, layer === "dist" ? source : "dist");
  if (!isDirectory(dir)) return undefined;
  const extension = layer === "dist" ? ".ts" : ".js";
  const realDir = fs.realpathSync(dir);
  const scripts = new Set([...tools.keys()].map((file) => realDir + path.sep + file.slice(0, -ext.length) + extension));
  const digest = () => {
    if (!isDirectory(dir)) return undefined;
    const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
    if (entries.some((entry) => !entry.isDirectory() && !entry.isFile())) return undefined;
    const hash = createHash("sha256");
    for (const file of entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort()) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      if (/^(?:remote|qa|emulate)\//.test(rel)) continue;
      hash.update(`${rel}\0${fileDigest(file)}\0`);
    }
    return hash.digest("hex");
  };
  return { scripts, digest };
}

/** The code of every tool, which such a page reads (excluding standalone CLI-only subtrees remote, qa, emulate). */
export const toolsCode = () => code([...tools.keys()].filter((f) => !/^(?:remote|qa|emulate)[\\/]/.test(f)));
/** The scripts that run when these do. */
const closure = (...roots: string[]) => {
  const reached = new Set(roots.map((f) => f + ext));
  for (const f of reached) for (const to of tools.get(f)?.imports ?? []) reached.add(to);
  return [...reached];
};

/** The stages whose results are remembered, and the runs of an outside tool any of them asks for (action.ts). */
const STAGES = ["simulate", "prove", "types", "tests", "traces", "explore", "action"] as const;
type Stage = (typeof STAGES)[number];

/**
 * What a remembered result of one stage was produced by: the code that runs it, the scripts it imports, and the
 * programs beneath. A simulation depends on Quint, Node and the code that simulates and generates the model it
 * simulates; a proof on Node, LemmaScript, Dafny, Z3 and the prover's code, since its unit's key holds all the unit
 * says, whichever code generated it. The part of the proof library a proof file calls (prove.ts, `libraryFor`) is part
 * of that key too. A typecheck runs VibeLang's compiler, and its key holds every tool's code. Tests, a driver's run and
 * an exploration may run any of these tools, as Studio's do, proofs included, so they depend on the verifier, or on
 * there being none; tests and a driver's run on all the tools' code too, and an exploration on the code that explores:
 * a page that runs the tools has their code in what it reads (explore.ts, `pageInputs`).
 * An action depends on none of the tools' code: its key names the tool, all the tool reads and the version of what a
 * kept run holds (action.ts, `ANSWERS`).
 * The versions and the verifier are read for each key, so a process that outlives a reinstall, as `watch` does, keys by
 * what is installed now.
 */
const exploreRunsTools = new AsyncLocalStorage<boolean>();
export const withExploreTools = <T>(runsTools: boolean, run: () => T): T => exploreRunsTools.run(runsTools, run);
const testsRunsTools = new AsyncLocalStorage<boolean>();
export const withTestsTools = <T>(runsTools: boolean, run: () => T): T => testsRunsTools.run(runsTools, run);
const tracesRunsTools = new AsyncLocalStorage<boolean>();
export const withTracesTools = <T>(runsTools: boolean, run: () => T): T => tracesRunsTools.run(runsTools, run);

const EXPLORE_CODE = ["explore", "chromium", "testing/profile", "run", "util"] as const;
const PLAIN_TESTS_ROOTS = [
  "testing/check", "testing/generate", "testing/vitest", "testing/index", "conformance",
  "machine", "vite", "alchemy", "chromium",
  "stories/meta", "stories/storybook", "stories/cli",
  "design/tokens", "design/project", "design/cli",
] as const;
const PLAIN_TRACES_ROOTS = ["conform", "conform-worker", "conformance", "machine", "testing/index", "testing/conformance"] as const;
const existingTools = (names: readonly string[]) => names.map((f) => f + ext).filter((f) => tools.has(f));
const existingClosure = (names: readonly string[]) => closure(...names.filter((f) => tools.has(f + ext)));

const toolchains = new Map<string, Promise<Key | undefined>>();
async function toolchainId(root: string, stage: Stage, runsTools = true): Promise<Key | undefined> {
  const plainExplore = stage === "explore" && !runsTools;
  const plainTests = stage === "tests" && !runsTools;
  const plainTraces = stage === "traces" && !runsTools;
  const plain = plainExplore || plainTests || plainTraces;
  const everything = (stage === "tests" || stage === "traces" || stage === "explore") && !plain;
  const proofVerifier = stage === "prove" ? await verifierIdentity() : "";
  const versions = (stage === "action" || stage === "prove" || stage === "simulate" ? []
    : stage === "types" || plain ? ["typescript", "vibelang"]
    : ["@informalsystems/quint", "typescript", "vibelang", ...everything ? ["lemmascript"] : []]).map(packageVersion);
  for (const tool of ["quint", "lsc"] as const) {
    if (!everything && !(tool === "quint" ? stage === "simulate" : stage === "prove")) continue;
    const program = installedProgram(root, tool);
    if (program && !program.id) return undefined;
    versions.push(program?.id ?? `no ${tool} launcher`);
  }
  const verifier = everything ? await verifierIdentity().catch((error: unknown) => error instanceof VersionUnsaid ? undefined : "no verifier") : proofVerifier;
  const needsVibelang = stage !== "action" && stage !== "prove" && stage !== "simulate";
  const compiler = needsVibelang ? await findVibelangBinary() : null;
  const vibelangStamp = compiler ? `${compiler}:${fileStamp(compiler)}` : "";
  const build = (): Key => {
    if (stage === "action") return {};
    const nodeMajor = process.versions.node.split(".")[0];
    const formalRuntime = `node@${nodeMajor}:${process.platform}:${process.arch}`;
    const node = `node@${process.versions.node}:${process.platform}:${process.arch}`;
    if (stage === "prove") return { node: formalRuntime, code: code(existingClosure(["prove", "lsc-worker"])), lsc: versions[0], verifier };
    if (stage === "simulate") return { quint: versions[0], node: formalRuntime, code: code(closure("simulate", "units")) };
    const vibelang = compiler ? `${versions[stage === "types" || plain ? 1 : 2]}:${executableDigest(compiler)}` : "no vibelang";
    if (stage === "types") return { node, code: code(closure("run", "util")), typescript: versions[0], vibelang };
    if (plainExplore) return { node, code: code(existingTools(EXPLORE_CODE)), typescript: versions[0], vibelang };
    if (plainTests) return { node, code: code(existingClosure(PLAIN_TESTS_ROOTS)), typescript: versions[0], vibelang };
    if (plainTraces) return { node, code: code(existingClosure(PLAIN_TRACES_ROOTS)), typescript: versions[0], vibelang };
    const [quint, typescript, , lemmascript, quintProgram, lscProgram] = versions;
    return { quint, node, code: code(stage === "explore" ? existingTools(EXPLORE_CODE) : [...tools.keys()]), typescript, vibelang, lemmascript, "quint program": quintProgram, "lsc program": lscProgram, verifier };
  };
  if (verifier === undefined) return build();
  const known = [stage, plain ? "plain" : "", ...versions, vibelangStamp, verifier].join(" ");
  let id = toolchains.get(known);
  if (id) return id;
  toolchains.set(known, (id = Promise.resolve().then(build)));
  // A failed probe is not remembered: the next check probes again.
  id.catch(() => toolchains.delete(known));
  return id;
}

/** The remembered results of one check: whether it may read them, and every entry it read or wrote. */
export interface Memory {
  root: string;
  fresh: boolean;
  used: Set<string>;
  wrote?: boolean;
  actionSignal?: AbortSignal;
  actionProjection?: { version: string; encode: (value: unknown) => unknown };
  /** Actual receipt bytes, including writes pending installation certification. */
  captureReceipt?: (receipt: { name: string; bytes: Uint8Array }) => void;
}
/** What a key is made of, each part by its name. A part that cannot be known makes the entry one never reused. */
export type Key = Record<string, string | undefined>;
/** How an entry was keyed, as `cache why` reads it: what it is for, when it was written, and each part as it was, or a long part by its digest. */
export interface Why { stage: Stage; subject: string; at: string; parts: Record<string, string> }
/**
 * An entry of `.spec-cache`, compressed, since a run of the simulator says megabytes: a line of JSON saying how it was
 * keyed (`Why`), and the JSON of what it holds.
 */
interface Entry { name: string; file: string; reusable: boolean; evaluator?: Evaluator; why: Omit<Why, "at"> }
const formats = [["zst", zstdDecompressBounded], ["gz", gunzipBounded]] as const;
const primaryExtension = `.${formats[0][0]}`;
const localCache = (root: string) => {
  const scope = checking.getStore();
  if (!scope) return cacheDirectory(root);
  let dir = scope.cacheDirs.get(root);
  if (dir === undefined) {
    dir = cacheDirectory(root);
    scope.cacheDirs.set(root, dir);
  }
  return dir;
};
const formalCache = new AsyncLocalStorage<{ directory: string; used: Set<string> }>();
const sharedCache = (name: string) => isActionEntry(name) ? formalCache.getStore() : undefined;
const cacheFile = (root: string, name: string) => path.join(sharedCache(name)?.directory ?? localCache(root), name);

export async function withFormalCache<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const scope = { directory: path.resolve(directory), used: new Set<string>() };
  const result = await formalCache.run(scope, run);
  pruneCache(scope.directory, scope.used, isActionEntry);
  return result;
}

const SHOWN_PART = 2048;
const shownPart = (part: string | undefined) => part === undefined ? "(unknown)"
  : part.length <= SHOWN_PART ? part : `sha256:${createHash("sha256").update(part).digest("hex").slice(0, 16)}/${part.length}`;

/**
 * The entry that remembers a result of `stage` for `subject`, under the tools that produce it and `key`. The subject
 * names what the result is for across changes, a unit or a package, so that `cache why` can tell what changed between
 * its entries; it is part of the key, which must still hold everything that decides the result.
 */
export async function entry(root: string, stage: Stage, subject: string, key: Key,
  evaluates = ["simulate", "tests", "traces"].includes(stage) || (stage === "explore" && (exploreRunsTools.getStore() ?? true))): Promise<Entry> {
  const staticTests = stage === "tests" && typeof key.inputs === "string" && /^static-v\d+:/.test(key.inputs);
  const effectiveSubject = staticTests ? `${subject}#static` : subject;
  const runsTools = stage === "explore" ? (exploreRunsTools.getStore() ?? true)
    : stage === "tests" ? !staticTests && (testsRunsTools.getStore() ?? true)
    : stage === "traces" ? (tracesRunsTools.getStore() ?? true)
    : true;
  const effectiveEvaluates = staticTests ? false : evaluates && (stage === "simulate" || runsTools);
  const evaluator = effectiveEvaluates ? evaluatorForCheck(root) : undefined;
  const toolchain = await toolchainId(root, stage, runsTools);
  const parts: Key = {
    ...toolchain ? Object.fromEntries(Object.entries(toolchain).map(([name, part]) => [`toolchain.${name}`, part])) : { toolchain: undefined },
    ...effectiveEvaluates ? { evaluator: evaluator?.id } : {},
    ...key,
  };
  const named = Object.entries(parts);
  const reusable = named.every(([, part]) => part !== undefined);
  const name = `${stage}-${sha(stage, effectiveSubject, ...named.flatMap(([n, part]) => [n, part ?? ""])).slice(0, 24)}.json${primaryExtension}`;
  return { name, file: cacheFile(root, name), reusable, evaluator, why: { stage, subject: effectiveSubject, parts: Object.fromEntries(named.map(([n, part]) => [n, shownPart(part)])) } };
}
const touchedByMemory = new WeakMap<Memory, Set<string>>();
/** Entries are deleted when unused for a while (see collectGarbage), so a hit says the entry is in use. */
function use(memory: Memory, name: string, knownMtimeMs?: number): boolean {
  memory.used.add(name);
  sharedCache(name)?.used.add(name);
  const file = cacheFile(memory.root, name);
  const check = checking.getStore();
  let seen = touchedByMemory.get(memory);
  if (!seen) touchedByMemory.set(memory, seen = new Set());
  if (check?.touched.has(file) || seen.has(file)) return false;
  check?.touched.add(file);
  seen.add(file);
  try {
    const nowMs = Date.now();
    const mtimeMs = knownMtimeMs ?? fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs === undefined || nowMs - mtimeMs < USE_TOUCH_MS) return false;
    const now = new Date(nowMs);
    fs.utimesSync(file, now, now);
    return true;
  } catch { /* still a hit */
    return false;
  }
}
function projectedEntry(memory: Memory, at: Entry): Entry | undefined {
  if (!memory.actionProjection || !isActionEntry(at.name)) return undefined;
  const raw = at.name.slice(0, -primaryExtension.length);
  const name = `action-${sha("projection", raw, memory.actionProjection.version).slice(0, 24)}.json${primaryExtension}`;
  return { ...at, name, file: cacheFile(memory.root, name) };
}
function dirGzSet(check: Check, dir: string): Set<string> {
  let set = check.dirGzEntries.get(dir);
  if (set) return set;
  set = new Set();
  try {
    for (const file of fs.readdirSync(dir)) if (file.endsWith(".json.gz")) set.add(file);
  } catch { /* dir may not exist yet */ }
  check.dirGzEntries.set(dir, set);
  return set;
}
function recallWithMeta<T>(memory: Memory, raw: Entry): { value: T; stale: boolean } | undefined {
  const projected = projectedEntry(memory, raw);
  if (!projected) memory.used.add(raw.name);
  const check = checking.getStore();
  if (memory.fresh || !raw.reusable || check?.changed || check?.closed) return undefined;
  const compact = projected && readReceiptWithMeta<T>(memory, projected);
  if (compact !== undefined) return compact;
  memory.used.add(raw.name);
  return readReceiptWithMeta<T>(memory, raw);
}
/** What an entry holds, or undefined. An entry that cannot be read, cut short by a kill or a full disk, is deleted and is a miss. */
export function recall<T>(memory: Memory, raw: Entry): T | undefined {
  return recallWithMeta<T>(memory, raw)?.value;
}

function resolveSharedCas(root: string): SharedCasInfo {
  const scope = checking.getStore();
  if (scope?.sharedCas.has(root)) return scope.sharedCas.get(root)!;
  let resolved: SharedCasInfo = null;
  try {
    let dir = fs.realpathSync(path.resolve(root));
    const start = dir;
    for (;;) {
      const dotgit = path.join(dir, ".git");
      const stat = fs.lstatSync(dotgit, { throwIfNoEntry: false });
      if (stat) {
        let commonDir: string | undefined;
        if (stat.isDirectory()) {
          commonDir = dotgit;
        } else if (stat.isFile()) {
          const line = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, "utf8"))?.[1]?.trim();
          if (line) {
            const gitDir = path.resolve(dir, line);
            const commonFile = path.join(gitDir, "commondir");
            commonDir = fs.existsSync(commonFile)
              ? path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim())
              : gitDir;
          }
        }
        if (commonDir && fs.statSync(commonDir, { throwIfNoEntry: false })?.isDirectory()) {
          const casDir = path.join(commonDir, "vibestack-spec-cache");
          let fallbackMainCache: string | undefined;
          if (path.basename(commonDir) === ".git") {
            const rawMainRoot = path.dirname(commonDir);
            const mainRoot = (() => { try { return fs.realpathSync(rawMainRoot); } catch { return rawMainRoot; } })();
            if (mainRoot !== dir) {
              const relPkg = path.relative(dir, start);
              const localDir = localCache(root);
              const relCache = path.relative(path.resolve(root), localDir);
              if (!relCache.startsWith("..") && !path.isAbsolute(relCache)) {
                fallbackMainCache = path.join(mainRoot, relPkg, relCache);
              }
            }
          }
          resolved = { casDir, fallbackMainCache };
        }
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* not inside a git repo */ }
  scope?.sharedCas.set(root, resolved);
  return resolved;
}

function linkOrCloneFile(source: string, dest: string): boolean {
  const dir = path.dirname(dest);
  const tmp = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.seed`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.linkSync(source, tmp);
    } catch {
      fs.copyFileSync(source, tmp, fs.constants.COPYFILE_FICLONE);
    }
    fs.renameSync(tmp, dest);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function writeCacheReceipt(root: string, file: string, bytes: Buffer) {
  writeWhole(file, bytes);
  const name = path.basename(file);
  if (!ENTRY.test(name) || path.dirname(file) !== localCache(root)) return;
  const shared = resolveSharedCas(root);
  if (!shared) return;
  const target = path.join(shared.casDir, name);
  const casTmp = path.join(shared.casDir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.mkdirSync(shared.casDir, { recursive: true });
    try {
      fs.linkSync(file, casTmp);
    } catch {
      fs.copyFileSync(file, casTmp, fs.constants.COPYFILE_FICLONE);
    }
    fs.renameSync(casTmp, target);
  } catch { /* optional worktree share */ } finally {
    fs.rmSync(casTmp, { force: true });
  }
}

function parseReceipt<T>(bytes: Buffer, decompress: (input: Buffer) => Buffer): T {
  const text = decompress(bytes).toString("utf8");
  const held = text.indexOf("\n");
  if (held < 0) throw new Error("an entry without its key");
  return JSON.parse(text.slice(held + 1)) as T;
}

function readReceiptWithMeta<T>(memory: Memory, { name, file }: Entry): { value: T; stale: boolean } | undefined {
  const check = checking.getStore();
  const fileBase = file.slice(0, -primaryExtension.length);
  const nameBase = name.slice(0, -primaryExtension.length);
  const dir = path.dirname(file);
  const isLocal = dir === localCache(memory.root);
  const expired = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const [extension, decompress] of formats) {
    const actual = `${nameBase}.${extension}`;
    const stored = `${fileBase}.${extension}`;
    if (extension === "gz" && check && !dirGzSet(check, dir).has(actual)) continue;
    let bytes: Buffer | undefined;
    let mtimeMs: number | undefined;
    let value: T | undefined;
    const pending = check?.pending.get(stored) ?? check?.pendingDafny.get(stored);
    if (pending) {
      bytes = pending.bytes;
      mtimeMs = Date.now();
    } else {
      let fd: number | undefined;
      try {
        fd = fs.openSync(stored, "r");
        mtimeMs = fs.fstatSync(fd).mtimeMs;
        bytes = fs.readFileSync(fd);
      } catch {
        bytes = undefined;
      } finally {
        if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      if (bytes === undefined && extension === "zst" && isLocal && !sharedCache(name)) {
        const shared = resolveSharedCas(memory.root);
        const casFile = shared ? path.join(shared.casDir, actual) : undefined;
        const sources = shared
          ? [casFile!, ...(shared.fallbackMainCache ? [path.join(shared.fallbackMainCache, actual)] : [])]
          : [];
        for (const source of sources) {
          let srcFd: number | undefined;
          let srcBytes: Buffer;
          let srcMtimeMs: number;
          try {
            srcFd = fs.openSync(source, "r");
            const stat = fs.fstatSync(srcFd);
            if (!stat.isFile() || stat.mtimeMs < expired) continue;
            srcMtimeMs = stat.mtimeMs;
            srcBytes = fs.readFileSync(srcFd);
          } catch {
            continue;
          } finally {
            if (srcFd !== undefined) try { fs.closeSync(srcFd); } catch { /* ignore */ }
          }
          try {
            value = parseReceipt<T>(srcBytes, decompress);
          } catch {
            if (source === casFile) fs.rmSync(source, { force: true });
            continue;
          }
          bytes = srcBytes;
          mtimeMs = srcMtimeMs;
          if (linkOrCloneFile(source, stored) && casFile && source !== casFile) {
            linkOrCloneFile(stored, casFile);
          }
          break;
        }
      }
      if (bytes === undefined) continue;
    }
    if (value === undefined) {
      try {
        value = parseReceipt<T>(bytes, decompress);
      } catch {
        fs.rmSync(stored, { force: true });
        if (extension === "gz" && check) dirGzSet(check, dir).delete(actual);
        continue;
      }
    }
    const stale = use(memory, actual, mtimeMs);
    memory.captureReceipt?.({ name: actual, bytes });
    return { value, stale };
  }
  return undefined;
}
/** Remember `value` under an entry, unless this process cannot say which tools computed it: then the next check computes it again. */
export function store(memory: Memory, raw: Entry, value: unknown, source?: { program: Program; began: number } | "dafny") {
  const { evaluator, reusable } = raw;
  const projected = projectedEntry(memory, raw);
  if (!projected) memory.used.add(raw.name);
  const check = checking.getStore();
  if (isUnsure() || check?.changed || check?.closed || !reusable) return;
  if (evaluator) {
    if (check) check.verify.add(evaluator);
    else if (!evaluator.unchanged()) return;
  }
  const action = source === "dafny" ? undefined : source;
  if (action) {
    if (!check) {
      if (!action.program.unchanged()) return;
      if (!verifyIsolatedProgram(action.program)) return;
    } else if (!check.isolatedVerified.has(action.program)) {
      if (!verifyIsolatedProgram(action.program)) {
        check.changed = true;
        resetPending(check);
        throw new InstallationChanged();
      }
    }
  }
  const compact = projected && memory.actionProjection?.encode(value);
  const { name, file } = projected && compact !== undefined ? projected : raw;
  const bytes = zstdFast(`${JSON.stringify({ ...raw.why, at: new Date().toISOString() } satisfies Why)}\n${JSON.stringify(compact === undefined ? value : compact)}`);
  memory.used.add(name);
  memory.wrote = true;
  sharedCache(name)?.used.add(name);
  if (check && (source === "dafny" || /^(?:prove|tests|traces|explore)-/.test(raw.name))) {
    if (/^(?:tests|traces|explore)-/.test(raw.name)) check.dafnyNeedsAll = true;
    check.dafnyBytes += bytes.length - (check.pendingDafny.get(file)?.bytes.length ?? 0);
    check.pendingDafny.set(file, { root: memory.root, bytes });
    if (pendingLimit(check)) publishDafny(check, false);
    memory.captureReceipt?.({ name, bytes });
    return;
  }
  if (action) check?.verify.add(action.program);
  else if (check && raw.name.startsWith("simulate-")) {
    const quint = check.programs.get(`quint\0${path.resolve(memory.root)}`);
    if (quint?.id) check.verify.add(quint);
  }
  if (!check?.verify.size) writeCacheReceipt(memory.root, file, bytes);
  else {
    check.bytes += bytes.length - (check.pending.get(file)?.bytes.length ?? 0);
    check.pending.set(file, { root: memory.root, bytes });
    const now = performance.now();
    if (!action
      || pendingLimit(check)
      || now - check.lastPublished >= PUBLISH_INTERVAL_MS
      || (now - action.began >= PUBLISH_INTERVAL_MS && now - check.lastPublished >= SLOW_ACTION_PUBLISH_GAP_MS)) {
      publishChecked(check);
    }
  }
  memory.captureReceipt?.({ name, bytes });
}

/**
 * `produce()`, or what it returned the last time for the same key, if that was
 * worth keeping. This is what keeps a check, and an accept, proportional to what changed; only a nightly check
 * reads none of it. Every entry read or written is recorded as used, so that a
 * full check keeps its results while pruning older branches and profiles. A result also names the entries its
 * producer used, the runs of tools beneath it, and a hit keeps those in use too: a change to these tools asks for the
 * result again, and finds the runs still there. Work delayed by a queue reads the same entry once more on admission.
 */
export async function remembered<T>(memory: Memory, at: Entry | Promise<Entry>, produce: (memory: Memory) => T | Promise<T>,
  keep: (result: T) => boolean, schedule?: (work: (waited: boolean) => Promise<T>) => Promise<T>): Promise<T> {
  const e = await at;
  const hit = recallWithMeta<{ result: T; used: string[] }>(memory, e);
  if (hit !== undefined) {
    if (hit.stale) {
      for (const name of hit.value.used) use(memory, name);
    } else {
      for (const name of hit.value.used) {
        memory.used.add(name);
        sharedCache(name)?.used.add(name);
      }
    }
    return hit.value.result;
  }
  const compute = async () => {
    const own: Memory = { ...memory, used: new Set(), wrote: false };
    const result = await produce(own);
    for (const name of own.used) memory.used.add(name);
    if (own.wrote) memory.wrote = true;
    if (keep(result)) store(memory, e, { result, used: [...own.used] });
    return result;
  };
  return schedule ? schedule((waited) => waited ? remembered(memory, e, produce, keep) : compute()) : compute();
}

const ENTRY = new RegExp(`^(${STAGES.join("|")})-(?:.*-)?[a-f0-9]{24}\\.json\\.(?:${formats.map(([extension]) => extension).join("|")})$`);
export const isActionEntry = (name: string) => name.startsWith("action-") && ENTRY.test(name);

/**
 * The cache directory of a project, made if it is not there. Cross-worktree sharing happens read-through via
 * `<git-common-dir>/vibestack-spec-cache/` on miss, avoiding eager cloning and `git` subprocess forks.
 */
export function openCache(root: string, cache = cacheDirectory(root)): string {
  fs.mkdirSync(cache, { recursive: true });
  return cache;
}


/** A part of a key that differs between two entries for one subject, by its path: a value inside a part that is JSON is told apart by its own path. */
export interface Changed { part: string; before?: string; after?: string }
/** An entry written for a subject that already had one: the result was produced again because these parts of its key changed. */
export interface Miss { stage: Stage; subject: string; at: string; was: string; now: string; changed: Changed[] }

function leaves(parts: Record<string, string>): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (at: string, value: unknown) => {
    if (value !== null && typeof value === "object") for (const [name, inner] of Object.entries(value)) walk(`${at}.${name}`, inner);
    else found.set(at, typeof value === "string" ? value : JSON.stringify(value));
  };
  for (const [name, part] of Object.entries(parts)) {
    let value: unknown = part;
    if (/^[[{]/.test(part)) try { value = JSON.parse(part); } catch { /* a part that only looks like JSON is shown whole */ }
    walk(name, value);
  }
  return found;
}

const isWhy = (value: unknown): value is Why => typeof value === "object" && value !== null
  && "stage" in value && STAGES.some((stage) => stage === value.stage) && "subject" in value && typeof value.subject === "string"
  && "at" in value && typeof value.at === "string" && "parts" in value && typeof value.parts === "object" && value.parts !== null
  && Object.values(value.parts).every((part) => typeof part === "string");

/** How each entry in the project's cache was keyed: its first line, or nothing for an entry that cannot be read. */
function keyedEntries(root: string): { name: string; why: Why }[] {
  const directory = cacheDirectory(root);
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => ENTRY.test(name)).sort().flatMap((name) => {
    const decompress = formats.find(([extension]) => name.endsWith(`.${extension}`))![1];
    try {
      const bytes = decompress(fs.readFileSync(path.join(directory, name)));
      const why: unknown = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString("utf8"));
      return isWhy(why) ? [{ name, why }] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Why the cache missed: for each entry written for a subject that already had one, the parts of its key that differ
 * from the nearest earlier entry for that subject, and how often each part differed. A subject whose spec changed shows
 * its input; one whose tools or verifier changed shows that part, down to the value inside it.
 */
export function explainMisses(root: string): { entries: number; misses: Miss[]; parts: Record<string, number> } {
  const keyed = keyedEntries(root);
  const subjects = new Map<string, typeof keyed>();
  for (const e of keyed) {
    const subject = `${e.why.stage}\0${e.why.subject}`;
    const group = subjects.get(subject);
    if (group) group.push(e);
    else subjects.set(subject, [e]);
  }
  const misses: Miss[] = [];
  for (const group of subjects.values()) {
    if (group.length < 2) continue;
    const sorted = group.sort((a, b) => a.why.at.localeCompare(b.why.at) || a.name.localeCompare(b.name));
    const window = sorted.length > 32 ? sorted.slice(-32) : sorted;
    const ordered = window.map((e) => ({ ...e, leaves: leaves(e.why.parts) }));
    for (let i = 1; i < ordered.length; i++) {
      const later = ordered[i];
      let bestEarlier = ordered[0];
      let bestChanged: Changed[] | undefined;
      for (let j = 0; j < i; j++) {
        const earlier = ordered[j];
        const changed: Changed[] = [];
        let exceeded = false;
        const limit = bestChanged?.length ?? Infinity;
        for (const [part, before] of earlier.leaves) {
          const after = later.leaves.get(part);
          if (before !== after) {
            changed.push({ part, before, after });
            if (changed.length >= limit) { exceeded = true; break; }
          }
        }
        if (!exceeded) {
          for (const [part, after] of later.leaves) {
            if (!earlier.leaves.has(part)) {
              changed.push({ part, before: undefined, after });
              if (changed.length >= limit) { exceeded = true; break; }
            }
          }
        }
        if (!exceeded && changed.length < limit) {
          bestEarlier = earlier;
          bestChanged = changed;
          if (changed.length === 0) break;
        }
      }
      misses.push({ stage: later.why.stage, subject: later.why.subject, at: later.why.at, was: bestEarlier.name, now: later.name, changed: bestChanged ?? [] });
    }
  }
  const parts: Record<string, number> = {};
  for (const { changed } of misses) for (const { part } of changed) parts[part] = (parts[part] ?? 0) + 1;
  return { entries: keyed.length, misses: misses.sort((a, b) => a.at.localeCompare(b.at)), parts };
}


const SHARED_CAS_BUDGET_BYTES = 512 * 2 ** 20;
const SHARED_CAS_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function pruneSharedCas(root: string, inUse: ReadonlySet<string>) {
  const shared = resolveSharedCas(root);
  if (!shared || !fs.existsSync(shared.casDir)) return;
  const stampFile = path.join(shared.casDir, ".pruned");
  const stampStat = fs.lstatSync(stampFile, { throwIfNoEntry: false });
  if (stampStat && Date.now() - stampStat.mtimeMs < SHARED_CAS_PRUNE_INTERVAL_MS) return;
  const release = tryLock(path.join(shared.casDir, "lock"));
  if (typeof release === "number") return;
  try {
    pruneCache(shared.casDir, inUse, (name) => ENTRY.test(name), undefined, true, SHARED_CAS_BUDGET_BYTES);
    try { fs.writeFileSync(stampFile, ""); } catch { /* optional */ }
  } finally {
    release();
  }
}

function pruneProofShared(root: string) {
  const dir = path.join(root, "gen", "proof", ".shared");
  if (!fs.existsSync(dir)) return;
  const now = Date.now();
  const expired = now - 30 * 24 * 60 * 60 * 1000;
  const recentGrace = now - VIEW_RECENT_GRACE_MS;
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const isTmp = name.endsWith(".tmp") || name.startsWith(".tmp-");
      if (isTmp ? stat.mtimeMs < recentGrace : stat.mtimeMs < expired) {
        fs.rmSync(file, { recursive: true, force: true });
      }
    }
  } catch { /* optional cleanup */ }
}

/** Keep recent branches and profiles for a month, within the larger of 256 MiB and three times what this check uses; never evict this check's entries. */
export function collectGarbage(memory: Memory, conservative = false) {
  pruneCache(localCache(memory.root), memory.used, undefined, undefined, conservative);
  pruneSharedCas(memory.root, memory.used);
  pruneProofShared(memory.root);
}

const isTransientCacheTemp = (name: string) => name.endsWith(".tmp") || name.endsWith(".seed") || name.startsWith(".tmp-");

function pruneCache(directory: string, inUse: ReadonlySet<string>, owns?: (name: string) => boolean, maxEntries?: number, conservative = false, baseBudget = 256 * 2 ** 20) {
  if (!fs.existsSync(directory)) return;
  const now = Date.now();
  const expired = now - 30 * 24 * 60 * 60 * 1000;
  const recentGrace = now - VIEW_RECENT_GRACE_MS;
  const retained: { file: string; size: number; touched: number; used: boolean }[] = [];
  for (const name of fs.readdirSync(directory)) {
    if (name === "lock" || name === "gen-manifest.json" || name === "check-manifest.json" || name === ".pruned") continue;
    const transient = isTransientCacheTemp(name);
    if (!transient && owns && !owns(name)) continue;
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (transient) {
      if (stat.mtimeMs < recentGrace) fs.rmSync(file, { recursive: true, force: true });
      continue;
    }
    const used = inUse.has(name);
    if (!used && ((!owns && !ENTRY.test(name)) || !stat.isFile() || stat.mtimeMs < expired))
      fs.rmSync(file, { recursive: true, force: true });
    else retained.push({ file, size: stat.size, touched: stat.mtimeMs, used });
  }
  let bytes = retained.reduce((total, entry) => total + entry.size, 0);
  let count = retained.length;
  const budget = Math.max(baseBudget, 3 * retained.reduce((total, entry) => total + (entry.used ? entry.size : 0), 0));
  for (const entry of retained.filter((entry) => !entry.used).sort((a, b) => a.touched - b.touched || a.file.localeCompare(b.file))) {
    if (conservative && entry.touched >= recentGrace) break;
    const overBytes = bytes > budget;
    const overCount = maxEntries !== undefined && count > maxEntries && entry.touched < recentGrace;
    if (!overBytes && !overCount) break;
    fs.rmSync(entry.file, { force: true });
    bytes -= entry.size;
    count--;
  }
}
