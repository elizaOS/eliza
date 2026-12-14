import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { entry } from "../cache.ts";
import { cacheDirectory, type ResolvedOwnerConfig } from "../config.ts";
import { exec, formatStamp, onPath, writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { fileDigest } from "../util.ts";
import { rustSettingsFiles } from "./stamps.ts";
import type { ReplayRequest, StageOutcome } from "./types.ts";

export function isFormatSkipped(stages: ResolvedOwnerConfig["stages"]): boolean {
  return stages.format === "skip" || (stages as { readonly lint?: string }).lint === "skip";
}

interface PreparedTrace {
  readonly traceContent: string;
  readonly kept: Awaited<ReturnType<typeof entry>> | undefined;
  readonly okSummary: string;
}

export type PreparedReplay = { readonly immediate: StageOutcome } | PreparedTrace;

export interface ReplayItem extends PreparedTrace {
  readonly req: ReplayRequest;
  readonly resolve: (outcome: StageOutcome) => void;
}

export function missingReplayEvidence(req: ReplayRequest): StageOutcome | undefined {
  if (req.traces.every((trace) => trace.length) &&
      req.traces.some((trace) => trace.some((step) => (req.model.stateType && step.state !== undefined) || step.law || step.evaluated))) return undefined;
  return {
    ok: false, summary: `no Quint observations to replay for ${req.spec.name}`,
    detail: "Check the initial state or add sampling sets such as <parameter>Values for the definitions and laws.",
    cacheable: false,
  };
}

export async function runGroupedReplayBatch<TPrep extends object>(
  reqs: readonly ReplayRequest[],
  prepare: (req: ReplayRequest) => Promise<{ readonly immediate: StageOutcome } | TPrep>,
  runGroup: (items: readonly ({ readonly req: ReplayRequest; readonly resolve: (outcome: StageOutcome) => void } & TPrep)[]) => Promise<void>,
): Promise<StageOutcome[]> {
  if (reqs.length === 0) return [];
  const outcomes = new Array<StageOutcome>(reqs.length);
  const pendingByGroup = new Map<string, { idx: number; req: ReplayRequest; prep: TPrep }[]>();
  const prepared = await Promise.all(reqs.map((req) => prepare(req)));
  for (let i = 0; i < reqs.length; i += 1) {
    const p = prepared[i]!;
    if ("immediate" in p) {
      outcomes[i] = p.immediate;
    } else {
      const req = reqs[i]!;
      const key = `${path.resolve(req.ownerDir)}\0${Boolean(req.wireRoundtrip)}\0${Boolean(req.frozen)}`;
      const list = pendingByGroup.get(key) ?? [];
      list.push({ idx: i, req, prep: p });
      pendingByGroup.set(key, list);
    }
  }
  await Promise.all([...pendingByGroup.values()].map(async (group) => {
    const batchItems: ({ readonly req: ReplayRequest; readonly resolve: (outcome: StageOutcome) => void } & TPrep)[] = [];
    const promises = group.map(({ idx, req, prep }) => new Promise<void>((done) => {
      batchItems.push({
        ...prep,
        req,
        resolve: (outcome) => {
          outcomes[idx] = outcome;
          done();
        },
      });
    }));
    await runGroup(batchItems);
    await Promise.all(promises);
  }));
  return outcomes;
}

export function findBinaryIn(name: string, extraDirs: readonly string[] = []): string | undefined {
  const fromPath = onPath(name);
  if (fromPath) return fromPath;
  for (const dir of extraDirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function collectOwnerFiles(
  dir: string,
  skipDirs: ReadonlySet<string>,
  predicate: (name: string) => boolean,
  out: string[] = [],
  onSymlink?: (file: string) => void,
): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of entries) {
    if (skipDirs.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      collectOwnerFiles(full, skipDirs, predicate, out, onSymlink);
    } else if (item.isSymbolicLink()) {
      onSymlink?.(full);
    } else if (item.isFile() && predicate(item.name)) {
      out.push(full);
    }
  }
  return out;
}

export function computeOwnerFastStamps(
  root: string,
  files: readonly string[],
  clock?: { maxCtimeMs: number },
  bins?: readonly { name: string; path: string | undefined }[],
): readonly [string, string][] {
  const stamps: [string, string][] = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file, { bigint: true });
      const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
      if (clock && ctimeMs > clock.maxCtimeMs) clock.maxCtimeMs = ctimeMs;
      stamps.push([path.relative(root, file).replaceAll(path.sep, "/"), formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  for (const bin of bins ?? []) {
    if (!bin.path) continue;
    try {
      const stat = fs.statSync(bin.path, { bigint: true });
      stamps.push([`bin:${bin.name}`, formatStamp(stat)]);
    } catch {
      continue;
    }
  }
  return stamps;
}

export function computeOwnerFingerprint(
  ownerDir: string,
  files: readonly string[],
  tag: string,
  kind: "types" | "tests" | "driver",
  mode: TestProfile,
): string | undefined {
  if (!files.length) return undefined;
  const hash = createHash("sha256");
  hash.update(`${tag}\0${kind}\0${mode}\0`);
  for (const file of files) {
    const rel = path.relative(ownerDir, file).replaceAll(path.sep, "/");
    hash.update(rel);
    hash.update("\0");
    hash.update(fileDigest(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

const TOOL_VERSION_CACHE_VERSION = 2;
const TOOL_VERSION_DISK_LIMIT = 128;
const toolVersionCache = new Map<string, string>();
const toolVersionInFlight = new Map<string, Promise<string | undefined>>();

export function clearToolVersionCache(): void {
  toolVersionCache.clear();
  toolVersionInFlight.clear();
}

function binaryStatKey(file: string): string | undefined {
  try {
    const real = fs.realpathSync(file);
    return `${real}|${formatStamp(fs.statSync(real, { bigint: true }))}`;
  } catch {
    return undefined;
  }
}

function toolVersionCacheFile(cwd: string): string | undefined {
  let dir: string;
  try {
    dir = fs.realpathSync(path.resolve(cwd));
  } catch {
    return undefined;
  }
  const markers = ["vibestack.json", ".spec-cache", "Cargo.toml", "pyproject.toml", "foundry.toml", "Anchor.toml", "package.json"];
  for (let cur = dir; ; cur = path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, "vibestack.json"))) {
      try { return path.join(cacheDirectory(cur), "tool-versions.json"); } catch { return path.join(cur, ".spec-cache", "tool-versions.json"); }
    }
    if (markers.some((m) => fs.existsSync(path.join(cur, m)))) {
      return path.join(cur, ".spec-cache", "tool-versions.json");
    }
    const parent = path.dirname(cur);
    if (parent === cur || fs.existsSync(path.join(cur, ".git"))) break;
  }
  return path.join(dir, ".spec-cache", "tool-versions.json");
}

function readDiskToolVersions(cacheFile: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { version?: number; entries?: Record<string, string> };
    if (raw?.version === TOOL_VERSION_CACHE_VERSION && raw.entries && typeof raw.entries === "object") {
      return raw.entries;
    }
  } catch { /* ignore absent or unreadable cache */ }
  return {};
}

function writeDiskToolVersion(cacheFile: string, key: string, version: string): void {
  try {
    const entries = readDiskToolVersions(cacheFile);
    if (entries[key] === version) return;
    const keys = Object.keys(entries);
    if (keys.length >= TOOL_VERSION_DISK_LIMIT) {
      delete entries[keys[0]];
    }
    entries[key] = version;
    writeWhole(cacheFile, JSON.stringify({ version: TOOL_VERSION_CACHE_VERSION, entries }));
  } catch { /* best-effort disk cache write */ }
}

function rustToolchainStamp(cwd: string, command: string, args: readonly string[]): string {
  const rustup = process.env.RUSTUP_HOME || path.join(os.homedir(), ".rustup");
  const cargo = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
  const subcommand = command === "cargo" && args[0] && !args[0].startsWith("-") ? args[0] : undefined;
  const plugin = subcommand && findBinaryIn(`cargo-${subcommand}`, [path.join(cargo, "bin")]);
  const stamps = [
    rustup, cargo, process.env.RUSTUP_TOOLCHAIN, process.env.RUSTC,
    subcommand === "kani" ? process.env.KANI_HOME : undefined,
    plugin && binaryStatKey(plugin), ...rustSettingsFiles(cwd).map((file) => binaryStatKey(file)),
  ];
  return JSON.stringify(stamps);
}

function buildToolProbeKey(exe: string, args: readonly string[], cwd: string): { memKey: string; diskKey?: string } {
  const exeStat = binaryStatKey(exe);
  const resolvedCwd = path.resolve(cwd);
  const argStamps = args.map((arg) => {
    if (!arg || arg.startsWith("-")) return arg;
    const abs = path.isAbsolute(arg) ? arg : path.resolve(resolvedCwd, arg);
    const st = binaryStatKey(abs);
    return st ? `${arg}#${st}` : arg;
  });
  const baseName = path.basename(exe).replace(/\.exe$/i, "").toLowerCase();
  const context = /^(?:cargo(?:-.+)?|rustc|rustfmt|verus)$/.test(baseName)
    ? rustToolchainStamp(resolvedCwd, baseName, args)
    : /^(?:python[\d.]*|uv|pyright|basedpyright|ruff|mypy|crosshair|ty|pip-audit)$/.test(baseName)
      ? [process.env.VIRTUAL_ENV, process.env.UV_PROJECT_ENVIRONMENT, process.env.UV_PYTHON, process.env.PYTHONHOME, process.env.PYENV_VERSION]
      : undefined;
  const memKey = createHash("sha256").update(JSON.stringify([exe, exeStat, argStamps, context, resolvedCwd])).digest("hex");
  return { memKey, diskKey: exeStat ? memKey : undefined };
}

export async function probeToolVersion(
  exe: string | undefined,
  args: string[],
  cwd: string,
): Promise<string | undefined> {
  if (!exe) return undefined;
  const { memKey, diskKey } = buildToolProbeKey(exe, args, cwd);
  if (toolVersionCache.has(memKey)) return toolVersionCache.get(memKey);
  const cacheFile = diskKey ? toolVersionCacheFile(cwd) : undefined;
  if (cacheFile && diskKey) {
    const persisted = readDiskToolVersions(cacheFile)[diskKey];
    if (typeof persisted === "string") {
      toolVersionCache.set(memKey, persisted);
      return persisted;
    }
  }
  const pending = toolVersionInFlight.get(memKey);
  if (pending) return pending;
  const task = (async () => {
    try {
      const r = await exec(exe, args, cwd);
      const version = r.status === 0 ? r.stdout.trim().split("\n")[0] : undefined;
      if (version) {
        toolVersionCache.set(memKey, version);
        if (cacheFile && diskKey) writeDiskToolVersion(cacheFile, diskKey, version);
      }
      return version;
    } catch {
      return undefined;
    } finally {
      toolVersionInFlight.delete(memKey);
    }
  })();
  toolVersionInFlight.set(memKey, task);
  return task;
}

const cargoLocks = new Map<string, Promise<void>>();

export function resolveCargoWorkspaceRoot(cwd: string): string {
  const start = path.resolve(cwd);
  let nearestManifest: string | undefined;
  for (let cur = start; ; cur = path.dirname(cur)) {
    const manifestPath = path.join(cur, "Cargo.toml");
    if (fs.existsSync(manifestPath)) {
      nearestManifest ??= cur;
      try {
        if (/^\s*\[workspace\]/m.test(fs.readFileSync(manifestPath, "utf8"))) return cur;
      } catch { /* ignore */ }
    }
    const parent = path.dirname(cur);
    if (parent === cur || fs.existsSync(path.join(cur, ".git"))) break;
  }
  return nearestManifest ?? start;
}

export async function withCargoLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = process.env.CARGO_TARGET_DIR
    ? path.resolve(cwd, process.env.CARGO_TARGET_DIR)
    : resolveCargoWorkspaceRoot(cwd);
  const prior = cargoLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.then(() => current, () => current);
  cargoLocks.set(lockKey, tail);
  await prior.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (cargoLocks.get(lockKey) === tail) cargoLocks.delete(lockKey);
  }
}

function isCargoNetworkFailure(output: string): boolean {
  return /failed to download|could not connect|network|failed to get `|spurious network|failed to query replaced source|Could not resolve host/i.test(output);
}

function withSccacheEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (process.env.RUSTC_WRAPPER || env?.RUSTC_WRAPPER) return env;
  const sccache = findBinaryIn("sccache", [path.join(os.homedir(), ".cargo", "bin")]);
  if (!sccache) return env;
  return { ...env, RUSTC_WRAPPER: sccache };
}

export async function runCargoCommand(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  cancellation?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  const cargoExe = findBinaryIn("cargo", [path.join(os.homedir(), ".cargo", "bin")]);
  if (!cargoExe) return { ok: false, output: "cargo is not installed or not on PATH" };
  return withCargoLock(cwd, async () => {
    const mergedEnv = withSccacheEnv(env);
    const runEnv = mergedEnv ? { ...process.env, ...mergedEnv } : process.env;
    const first = await exec(cargoExe, args, cwd, runEnv, undefined, cancellation);
    const firstOut = `${first.stdout}\n${first.stderr}`.trim();
    if (first.status === 0 && !first.stopped) return { ok: true, output: firstOut };
    if (!args.includes("--offline") && isCargoNetworkFailure(firstOut)) {
      const retry = await exec(cargoExe, [args[0], "--offline", ...args.slice(1)], cwd, runEnv, undefined, cancellation);
      const retryOut = `${retry.stdout}\n${retry.stderr}`.trim();
      if (retry.status === 0 && !retry.stopped) return { ok: true, output: retryOut };
      return { ok: false, output: retryOut || firstOut };
    }
    return { ok: false, output: first.stopped ? `${first.stopped}\n${firstOut}`.trim() : firstOut };
  });
}

export interface ParsedCargoRunCommand {
  readonly binName: string;
  readonly buildArgs: readonly string[];
  readonly binArgs: readonly string[];
  readonly release: boolean;
  readonly profile?: string;
  readonly target?: string;
  readonly targetDir?: string;
  readonly manifestPath?: string;
}

const CARGO_VALUE_FLAGS = new Set(["-p", "--package", "--bin", "--manifest-path", "--features", "-F", "--profile", "--target", "--target-dir"]);
const CARGO_BOOL_FLAGS = new Set(["-q", "--quiet", "--release", "--all-features", "--no-default-features", "--offline", "--frozen", "--locked"]);

function tokenizeSimpleCommand(command: string): string[] | undefined {
  const trimmed = command.trim();
  if (!trimmed || /[;&|<>()$`\r\n]/.test(trimmed)) return undefined;
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) cur += trimmed[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (quote) return undefined;
  if (cur) tokens.push(cur);
  return tokens;
}

export function parseCargoRunCommand(command: string): ParsedCargoRunCommand | undefined {
  const tokens = tokenizeSimpleCommand(command);
  if (!tokens || tokens.length < 3 || tokens[0] !== "cargo" || tokens[1] !== "run") return undefined;
  const sep = tokens.indexOf("--", 2);
  const cargoFlags = sep >= 0 ? tokens.slice(2, sep) : tokens.slice(2);
  const binArgs = sep >= 0 ? tokens.slice(sep + 1) : [];

  let binName: string | undefined;
  let release = false;
  let profile: string | undefined;
  let target: string | undefined;
  let targetDir: string | undefined;
  let manifestPath: string | undefined;
  const buildArgs: string[] = [];

  for (let i = 0; i < cargoFlags.length; i++) {
    const tok = cargoFlags[i];
    if (CARGO_BOOL_FLAGS.has(tok)) {
      if (tok === "--release") release = true;
      if (tok !== "-q" && tok !== "--quiet") buildArgs.push(tok);
      continue;
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    if (!CARGO_VALUE_FLAGS.has(flag)) return undefined;
    const value = eq >= 0 ? tok.slice(eq + 1) : cargoFlags[++i];
    if (!value) return undefined;
    if (flag === "--bin") binName = value;
    else if (flag === "--profile") profile = value;
    else if (flag === "--target") target = value;
    else if (flag === "--target-dir") targetDir = value;
    else if (flag === "--manifest-path") manifestPath = value;
    buildArgs.push(flag, value);
  }

  if (!binName) return undefined;
  return {
    binName,
    buildArgs,
    binArgs,
    release,
    ...(profile ? { profile } : {}),
    ...(target ? { target } : {}),
    ...(targetDir ? { targetDir } : {}),
    ...(manifestPath ? { manifestPath } : {}),
  };
}

export function resolveCargoTargetExecutable(
  parsed: ParsedCargoRunCommand,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const baseDir = parsed.manifestPath ? path.dirname(path.resolve(cwd, parsed.manifestPath)) : cwd;
  const targetDir = parsed.targetDir
    ? path.resolve(cwd, parsed.targetDir)
    : env.CARGO_TARGET_DIR
      ? path.resolve(cwd, env.CARGO_TARGET_DIR)
      : path.join(resolveCargoWorkspaceRoot(baseDir), "target");
  const profileDir =
    parsed.profile === "dev" || parsed.profile === "test"
      ? "debug"
      : parsed.profile === "release" || parsed.profile === "bench"
        ? "release"
        : (parsed.profile ?? (parsed.release ? "release" : "debug"));
  const ext = process.platform === "win32" ? ".exe" : "";
  return parsed.target
    ? path.join(targetDir, parsed.target, profileDir, `${parsed.binName}${ext}`)
    : path.join(targetDir, profileDir, `${parsed.binName}${ext}`);
}

function shellQuoteArg(arg: string): string {
  if (process.platform === "win32") {
    return /[\s"]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
  }
  return /[^A-Za-z0-9_@%+=:,./-]/.test(arg) ? `'${arg.replaceAll("'", "'\\''")}'` : arg;
}

export async function resolveDirectCargoCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const parsed = parseCargoRunCommand(command);
  if (!parsed) return undefined;
  const cargoExe = findBinaryIn("cargo", [path.join(os.homedir(), ".cargo", "bin")]);
  if (!cargoExe) return undefined;
  const buildArgs = ["build", "--message-format=json-render-diagnostics", ...parsed.buildArgs];
  const built = await withCargoLock(cwd, async () => {
    const first = await exec(cargoExe, buildArgs, cwd, env);
    if (first.status === 0 && !first.stopped) return first;
    const firstOut = `${first.stdout}\n${first.stderr}`.trim();
    if (!buildArgs.includes("--offline") && isCargoNetworkFailure(firstOut)) {
      return exec(cargoExe, [buildArgs[0], "--offline", ...buildArgs.slice(1)], cwd, env);
    }
    return first;
  });
  if (built.status !== 0 || built.stopped) return undefined;
  let executable: string | undefined;
  for (const line of built.stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const msg = JSON.parse(line) as { reason?: string; target?: { name?: string; kind?: string[] }; executable?: string };
      if (msg.reason === "compiler-artifact" && msg.target?.name === parsed.binName && msg.target?.kind?.includes("bin") && typeof msg.executable === "string") {
        executable = msg.executable;
      }
    } catch { /* ignore non-JSON lines */ }
  }
  const candidate = executable ?? resolveCargoTargetExecutable(parsed, cwd, env);
  if (!fs.existsSync(candidate)) return undefined;
  return [shellQuoteArg(candidate), ...parsed.binArgs.map(shellQuoteArg)].join(" ");
}

export function finishVerifyOutcome(
  ok: boolean,
  output: string,
  okSummary: string,
  failSummary: string,
  onSuccess?: () => void,
): { readonly ok: boolean; readonly summary: string; readonly detail: string; readonly cacheable: boolean } {
  if (ok) onSuccess?.();
  return {
    ok,
    summary: ok ? okSummary : failSummary,
    detail: ok ? "" : output,
    cacheable: ok,
  };
}

export async function runVerifyTool(
  exe: string,
  args: string[],
  cwd: string,
  okSummary: string,
  failSummary: string,
  cancellation?: AbortSignal,
  onSuccess?: () => void,
): Promise<{ readonly ok: boolean; readonly summary: string; readonly detail: string; readonly cacheable: boolean }> {
  const r = await exec(exe, args, cwd, process.env, undefined, cancellation);
  const out = `${r.stdout}\n${r.stderr}`.trim();
  return finishVerifyOutcome(r.status === 0 && !r.stopped, out, okSummary, failSummary, onSuccess);
}
