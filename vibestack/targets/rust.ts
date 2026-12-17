import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { entry, recall, store, withTestsTools } from "../cache.ts";
import { cacheDirectory } from "../config.ts";
import { emitRustOwner, isGenInWorkspace, isWorkspaceManifest, parseWorkspaceMemberDirs, rustKaniOrigins } from "../gen/rust.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import { exec, writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { resolveRustInclude, rustCodeLines } from "../testing/rust-lex.ts";
import { digest, fileDigestIfExists, readRawCargoPackageName } from "../util.ts";
import { RUST_SKIPPED_DIRS as SKIP_DIRS, rustSourceInputs, untrackedRustInput } from "./rust-inputs.ts";
import {
  collectOwnerFiles,
  computeOwnerFastStamps,
  computeOwnerFingerprint,
  findBinaryIn,
  isFormatSkipped,
  missingReplayEvidence, type PreparedReplay, type ReplayItem,
  probeToolVersion,
  runCargoCommand,
  runGroupedReplayBatch,
} from "./shared.ts";
import { RUST_BINS, rustSettingsFiles, targetEnvironment } from "./stamps.ts";
import type {
  ReplayRequest,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
  VerifyRequest,
} from "./types.ts";

const RUST_EXTENSIONS = [".rs"] as const;
const RUST_MANIFESTS = ["Cargo.toml"] as const;
const RUST_LOCKFILES = ["Cargo.lock"] as const;
const RUST_IGNORE_DIRS = ["target"] as const;

const STRICT_CLIPPY_FLAGS = [
  "-D", "warnings",
  "-D", "clippy::unwrap_used",
  "-D", "clippy::expect_used",
  "-D", "clippy::panic",
  "-D", "clippy::todo",
  "-D", "clippy::unimplemented",
  "-D", "clippy::dbg_macro",
  "-D", "clippy::exit",
  "-D", "clippy::mem_forget",
  "-D", "clippy::await_holding_lock",
  "-D", "clippy::undocumented_unsafe_blocks",
  "-D", "clippy::too_many_lines",
] as const;

const STRICT_CLIPPY_TEST_FALLBACK_FLAGS = [
  "-D", "warnings",
  "-D", "clippy::todo",
  "-D", "clippy::unimplemented",
  "-D", "clippy::dbg_macro",
  "-D", "clippy::exit",
  "-D", "clippy::mem_forget",
  "-D", "clippy::await_holding_lock",
  "-D", "clippy::undocumented_unsafe_blocks",
] as const;

const STRICT_CLIPPY_LIB_PRINT_FLAGS = [
  "-D", "clippy::print_stdout",
  "-D", "clippy::print_stderr",
] as const;

const CLIPPY_TEST_ALLOW_KEYS = [
  "allow-unwrap-in-tests",
  "allow-expect-in-tests",
  "allow-panic-in-tests",
  "allow-dbg-in-tests",
] as const;

const CLIPPY_MAX_LINES_THRESHOLD = 250;
const NIGHTLY_PROPTEST_CASES = "512";

const RUST_CONFIG_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "rust-toolchain",
  "clippy.toml",
  ".clippy.toml",
  "rustfmt.toml",
  ".rustfmt.toml",
  "deny.toml",
]);

// eslint-disable-next-line no-control-regex
export function rustFileText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function rustFileSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const rustFileValueIdFields = new Set(["name", "kind", "type", "source"])
const rustFileValueSourceFields = new Set([])
export function rustFileValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (rustFileValueIdFields.has(field)) return rustFileText(value)
    if (rustFileValueSourceFields.has(field)) return rustFileSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(rustFileValue(item, depth + 1, seen, field))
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
      const clean = rustFileText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (rustFileValueIdFields.has(field) || rustFileValueSourceFields.has(field)) ? field : clean
      const cleaned = rustFileValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function rustFileName(value: unknown): string {
  return typeof value === "string" ? rustFileText(value) : ""
}

export const isRustFile = (name: string): boolean => rustFileText(name).endsWith(".rs") || RUST_CONFIG_FILES.has(rustFileText(name));

export function isRustTestFile(relPosixPath: string): boolean {
  const plain = rustFileText(relPosixPath);
  return /(?:^|\/)tests\/.*\.rs$/.test(plain) || /_test\.rs$/.test(plain);
}

function cargoExtraDirs(): string[] {
  return [path.join(process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "bin"), path.join(os.homedir(), ".local", "bin")];
}

function findRustBin(name: string): string | undefined {
  return findBinaryIn(name, cargoExtraDirs());
}

export { isWorkspaceManifest };

export function resolveUserCargoFmtArgs(ownerDir: string, ownerManifest: string): string[] | undefined {
  if (!isWorkspaceManifest(ownerManifest)) {
    return ["fmt", "--manifest-path", ownerManifest, "--", "--check"];
  }
  const genDir = path.resolve(ownerDir, "gen");
  const members = parseWorkspaceMemberDirs(ownerDir, ownerManifest);
  if (members.length === 0) {
    return ["fmt", "--all", "--", "--check"];
  }
  const userMembers = new Set(members.filter((d) => path.resolve(d) !== genDir));
  if (readRawCargoPackageName(ownerManifest)) userMembers.add(path.resolve(ownerDir));
  if (userMembers.size === 0) return undefined;
  const pkgs = [...userMembers]
    .map((d) => readRawCargoPackageName(path.join(d, "Cargo.toml")))
    .filter((name): name is string => Boolean(name));
  if (pkgs.length === 0) return ["fmt", "--all", "--", "--check"];
  return ["fmt", "--check", ...pkgs.flatMap((pkg) => ["-p", pkg])];
}

export function ensureClippyConfDir(root: string, ownerDir: string): string | undefined {
  let userContent = "";
  for (const name of ["clippy.toml", ".clippy.toml"]) {
    const candidate = path.join(ownerDir, name);
    if (fs.existsSync(candidate)) {
      try {
        userContent = fs.readFileSync(candidate, "utf8");
      } catch {
        return undefined;
      }
      break;
    }
  }
  for (const key of CLIPPY_TEST_ALLOW_KEYS) {
    if (new RegExp(`^\\s*${key}\\s*=\\s*false\\b`, "m").test(rustFileSource(userContent))) {
      return undefined;
    }
  }
  const missingLines = CLIPPY_TEST_ALLOW_KEYS
    .filter((key) => !new RegExp(`^\\s*${key}\\s*=`, "m").test(rustFileSource(userContent)))
    .map((key) => `${key} = true`);
  if (!/^\s*too-many-lines-threshold\s*=/m.test(rustFileSource(userContent))) {
    missingLines.push(`too-many-lines-threshold = ${CLIPPY_MAX_LINES_THRESHOLD}`);
  }
  const merged = userContent
    ? `${userContent.trimEnd()}\n${missingLines.length ? `${missingLines.join("\n")}\n` : ""}`
    : `${missingLines.join("\n")}\n`;
  const confDir = path.join(cacheDirectory(root), "clippy", digest(merged));
  const confFile = path.join(confDir, "clippy.toml");
  const existing = fs.existsSync(confFile) ? fs.readFileSync(confFile, "utf8") : undefined;
  if (existing !== merged) writeWhole(confFile, merged);
  return confDir;
}

export function workspaceHasDoctests(ownerDir: string, files = collectOwnerFiles(ownerDir, SKIP_DIRS, isRustFile)): boolean {
  const genPrefix = `${path.resolve(ownerDir, "gen")}${path.sep}`;
  for (const file of files) {
    if (!rustFileText(file).endsWith(".rs")) continue;
    const abs = path.resolve(file);
    if (abs.startsWith(genPrefix)) continue;
    const rel = path.relative(ownerDir, abs).replaceAll(path.sep, "/");
    if (isRustTestFile(rel)) continue;
    try {
      if (/^\s*\/\/[/!]\s*```/m.test(fs.readFileSync(abs, "utf8"))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function packageHasLibTarget(pkgDir: string): boolean {
  if (fs.existsSync(path.join(pkgDir, "src", "lib.rs"))) return true;
  const manifestPath = path.join(pkgDir, "Cargo.toml");
  if (!fs.existsSync(manifestPath)) return false;
  try {
    return /^\s*\[lib\]/m.test(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
}

function hasRustLibTarget(ownerDir: string, ownerManifest: string, hasOwner: boolean, hasGen: boolean): boolean {
  if (!hasOwner) return hasGen && packageHasLibTarget(path.join(ownerDir, "gen"));
  if (packageHasLibTarget(ownerDir)) return true;
  if (!isWorkspaceManifest(ownerManifest)) return false;
  const members = parseWorkspaceMemberDirs(ownerDir, ownerManifest);
  return members.some((memberDir) => packageHasLibTarget(memberDir));
}

function collectRustFiles(dir: string, kind: "types" | "tests" | "driver" | "explore", cwd = dir) {
  const keep = (file: string) => {
    if (kind === "types" || kind === "tests") return true;
    const rel = path.relative(dir, file).replaceAll(path.sep, "/");
    return !isRustTestFile(rel) && (kind !== "explore" || !/(?:^|\/)(?:bin\/driver[^/]*\.rs$|test\/)/.test(rel));
  };
  let unresolved: string | undefined;
  const sources = collectOwnerFiles(dir, SKIP_DIRS, isRustFile, [], (file) => {
    if (keep(file)) unresolved ??= `cannot safely track Rust symlink ${path.relative(dir, file)}`;
  }).filter(keep);
  const collected = new Set(sources);
  const assets = new Set<string>();
  const code = new Set(sources.filter((file) => file.endsWith(".rs")));
  for (const file of code) {
    const { includes, dynamic } = rustSourceInputs(file);
    for (const include of includes) {
      const asset = resolveRustInclude(dir, file, include);
      if (!asset) {
        unresolved ??= `cannot safely track a Rust include in ${path.relative(dir, file)}`;
      } else {
        assets.add(asset);
        collected.add(asset);
        if (include?.source) code.add(asset);
      }
    }
    if (dynamic) unresolved ??= `untracked Rust ${dynamic} input in ${path.relative(dir, file)}`;
  }
  const checkCargoConfig = (baseDir: string) => {
    for (const rel of [".cargo/config.toml", ".cargo/config"]) {
      const candidate = path.join(baseDir, rel);
      if (fs.existsSync(candidate)) collected.add(candidate);
    }
  };
  checkCargoConfig(dir);
  const manifestPath = path.join(dir, "Cargo.toml");
  if (fs.existsSync(manifestPath) && isWorkspaceManifest(manifestPath)) {
    for (const memberDir of parseWorkspaceMemberDirs(dir, manifestPath)) {
      checkCargoConfig(memberDir);
    }
  }
  for (const file of collected) {
    if (!code.has(file)) unresolved ??= untrackedRustInput(dir, file);
  }
  const settings = rustSettingsFiles(cwd, kind === "tests");
  for (const file of settings) {
    if (!collected.has(file) && /^config(?:\.toml)?$/.test(path.basename(file))) unresolved ??= untrackedRustInput(dir, file);
  }
  const environment = rustEnvironment(settings, kind === "tests");
  return { files: [...collected].sort((a, b) => a.localeCompare(b)), code, extraFiles: [...assets], environment, unresolved };
}

function rustEnvironment(files: readonly string[], tests: boolean): string {
  const settings = files.map((file) => [path.basename(file), fileDigestIfExists(file)]);
  return digest(JSON.stringify([targetEnvironment("rust", tests), settings]));
}

function rustFastStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  const genPrefix = `${path.resolve(ownerDir, "gen")}${path.sep}`;
  const { files: allFiles, environment } = collectRustFiles(ownerDir, "tests");
  const nonGen: string[] = [];
  const genFiles: string[] = [];
  for (const file of allFiles) {
    if (path.resolve(file).startsWith(genPrefix)) genFiles.push(file);
    else nonGen.push(file);
  }
  const bins = RUST_BINS.map((name) => ({ name, path: findRustBin(name) }));
  return [
    ["env:rust", environment],
    ...computeOwnerFastStamps(root, nonGen, clock, bins),
    ...computeOwnerFastStamps(root, genFiles, undefined),
  ];
}

function rustInputs(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile) {
  const { files, code, extraFiles, environment, unresolved } = collectRustFiles(ownerDir, kind);
  const key = unresolved ? undefined : computeOwnerFingerprint(ownerDir, files, `rust-v6:${environment}`, kind, mode);
  return { key, files, code, extraFiles, unresolved };
}

function rustExploreFingerprint(ownerDir: string, mode: TestProfile) {
  const { files, environment, unresolved } = collectRustFiles(ownerDir, "explore");
  return unresolved ? undefined : computeOwnerFingerprint(ownerDir, files, `rust-explore-v1:${environment}`, "driver", mode);
}

function rustOutcome(result: StageOutcome, inputs: ReturnType<typeof rustInputs>, identified: boolean): StageOutcome {
  if (!result.ok) return result;
  const reason = inputs.unresolved ?? (!identified ? "tool version unavailable" : undefined);
  return {
    ...result,
    extraFiles: inputs.extraFiles,
    cacheable: Boolean(result.cacheable && inputs.key && identified),
    summary: reason ? `${result.summary} (cache skipped: ${reason})` : result.summary,
  };
}

function wireJsonLine(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

function toolVersion(cmd: string, args: string[], cwd: string): Promise<string | undefined> {
  return probeToolVersion(findRustBin(cmd), args, cwd);
}

async function fingerprintRust(ownerDir: string, stage?: "types" | "tests" | "kani" | "verus"): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const auditBin = !stage && findRustBin("cargo-audit");
  const denyBin = !stage && findRustBin("cargo-deny");
  const types = !stage || stage === "types";
  const [rustcVer, cargoVer, clippyVer, rustfmtVer, nextestVer, kaniVer, verusVer, auditVer, denyVer] = await Promise.all([
    toolVersion("rustc", ["--version"], cwd),
    toolVersion("cargo", ["--version"], cwd),
    types ? toolVersion("cargo", ["clippy", "--version"], cwd) : undefined,
    types ? toolVersion("rustfmt", ["--version"], cwd) : undefined,
    (!stage || stage === "tests") && findRustBin("cargo-nextest") ? toolVersion("cargo", ["nextest", "--version"], cwd) : undefined,
    (!stage || stage === "kani") && findRustBin("cargo-kani") ? toolVersion("cargo", ["kani", "--version"], cwd) : undefined,
    !stage || stage === "verus" ? toolVersion("verus", ["--version"], cwd) : undefined,
    auditBin ? probeToolVersion(auditBin, ["audit", "--version"], cwd) : undefined,
    denyBin ? probeToolVersion(denyBin, ["deny", "--version"], cwd) : undefined,
  ]);
  const extra: Record<string, string> = {};
  if (cargoVer) extra.cargo = cargoVer;
  if (clippyVer) extra.clippy = clippyVer;
  if (rustfmtVer) extra.rustfmt = rustfmtVer;
  if (nextestVer) extra.nextest = nextestVer;
  if (kaniVer) extra.kani = kaniVer;
  if (verusVer) extra.verus = verusVer;
  if (auditVer) extra.audit = auditVer;
  if (denyVer) extra.deny = denyVer;
  return {
    id: "rust",
    version: rustcVer || "unknown",
    extra,
  };
}

function resolveRustReplayArgs(ownerDir: string, frozen: boolean): string[] | undefined {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(ownerDir);
  if (!hasGen) return undefined;
  const pkg = hasOwner && isGenInWorkspace(ownerDir, ownerManifest) && readRawCargoPackageName(genManifest);
  return ["test", ...(frozen ? ["--locked"] : []), ...(pkg ? ["-p", pkg] : ["--manifest-path", genManifest]),
    "--test", "replay", "--", "--nocapture", "--color", "never"];
}

async function runRustReplayItems(items: readonly ReplayItem[]): Promise<void> {
  if (items.length === 0) return;
  const first = items[0]!.req;
  const resolved = resolveRustReplayArgs(first.ownerDir, Boolean(first.frozen));
  if (!resolved) {
    const missing = path.join(first.ownerDir, "gen", "Cargo.toml");
    for (const item of items) {
      item.resolve({ ok: false, summary: `no generated Rust crate found at ${missing}` });
    }
    return;
  }

  const tracePath = path.join(cacheDirectory(first.root), `replay-rust-${randomUUID()}.jsonl`);
  writeWhole(tracePath, items.map((item) => item.traceContent).join(""));
  const r = await runCargoCommand(resolved, first.ownerDir, {
    VIBESTACK_REPLAY_TRACES: tracePath,
    VIBESTACK_WIRE_ROUNDTRIP: first.wireRoundtrip ? "1" : "0",
  }, first.memory.actionSignal).finally(() => fs.rmSync(tracePath, { force: true }));
  const expected = items.reduce((total, item) => total + item.req.traces.length, 0);
  const replayed = /^VibeStack replayed (\d+) traces$/m.exec(r.output);
  if (r.ok && (!/test result: ok\. 1 passed; 0 failed/.test(stripVTControlCharacters(r.output)) || Number(replayed?.[1]) !== expected)) {
    for (const item of items) {
      item.resolve({ ok: false, summary: `cargo did not confirm execution of all ${expected} Rust replay traces`, detail: r.output, cacheable: false });
    }
    return;
  }
  if (r.ok) {
    for (const item of items) {
      if (item.kept) store(item.req.memory, item.kept, true);
      item.resolve({ ok: true, summary: item.okSummary, cacheable: Boolean(item.kept) });
    }
    return;
  }

  if (items.length === 1) {
    items[0]!.resolve({
      ok: false,
      summary: `generated Rust core disagreed with Quint on ${first.spec.name}`,
      detail: r.output,
      cacheable: false,
    });
    return;
  }

  const mid = Math.floor(items.length / 2);
  await runRustReplayItems(items.slice(0, mid));
  await runRustReplayItems(items.slice(mid));
}

async function rustReplayInputs(ownerDir: string) {
  const gen = path.join(ownerDir, "gen");
  const { files, environment, unresolved } = collectRustFiles(gen, "tests", ownerDir);
  if (unresolved) return undefined;
  for (const file of ["Cargo.toml", "Cargo.lock", ".cargo/config", ".cargo/config.toml", "rust-toolchain", "rust-toolchain.toml"]) {
    const candidate = path.join(ownerDir, file);
    if (!fs.existsSync(candidate)) continue;
    if (untrackedRustInput(ownerDir, candidate, true)) return undefined;
    files.push(candidate);
  }
  const inputs = computeOwnerFingerprint(ownerDir, files, `rust-replay-v3:${environment}`, "tests", "normal");
  const [rustc, cargo] = await Promise.all(["rustc", "cargo"].map((cmd) => toolVersion(cmd, ["--version"], ownerDir)));
  return inputs && rustc && cargo ? { inputs, rustc, cargo } : undefined;
}

async function prepareRustReplayItem(req: ReplayRequest, batch: Map<string, ReturnType<typeof rustReplayInputs>>): Promise<PreparedReplay> {
  const missing = missingReplayEvidence(req);
  if (missing) return { immediate: missing };
  const manifest = path.join(req.ownerDir, "gen", "Cargo.toml");
  if (!fs.existsSync(manifest)) {
    return { immediate: { ok: false, summary: `no generated Rust crate found at ${manifest}` } };
  }
  const lines = req.traces.map((trace) => wireJsonLine({ module: req.spec.name, trace }));
  const traceContent = `${lines.join("\n")}\n`;
  const traceHash = digest(traceContent);
  const dir = path.resolve(req.ownerDir);
  const pending = batch.get(dir) ?? rustReplayInputs(dir);
  batch.set(dir, pending);
  const genInputs = await pending;
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const kept = genInputs
    ? await entry(req.root, "action", `rust-replay:${relOwner}:${req.spec.name}`, {
      format: "rust-replay-v3",
      ...genInputs,
      traceHash,
      frozen: String(Boolean(req.frozen)),
      wireRoundtrip: String(Boolean(req.wireRoundtrip)),
    }, false)
    : undefined;
  const okSummary = `generated Rust agrees with Quint on ${req.traces.length} traces${req.wireRoundtrip ? " (with JSON wire roundtrip)" : ""}`;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { immediate: { ok: true, summary: `${okSummary} (cached)`, cacheable: true } };
  }
  return { traceContent, kept, okSummary };
}

export async function replayRustBatch(reqs: readonly ReplayRequest[]): Promise<StageOutcome[]> {
  const batch = new Map<string, ReturnType<typeof rustReplayInputs>>();
  return runGroupedReplayBatch(reqs, (req) => prepareRustReplayItem(req, batch), runRustReplayItems);
}

const pendingReplays: { req: ReplayRequest; resolve: (result: StageOutcome) => void; reject: (error: unknown) => void }[] = [];

function replayRustOwner(req: ReplayRequest): Promise<StageOutcome> {
  return new Promise((resolve, reject) => {
    pendingReplays.push({ req, resolve, reject });
    if (pendingReplays.length !== 1) return;
    queueMicrotask(() => {
      const batch = pendingReplays.splice(0);
      void replayRustBatch(batch.map((item) => item.req)).then(
        (outcomes) => batch.forEach((item, i) => item.resolve(outcomes[i]!)),
        (error: unknown) => batch.forEach((item) => item.reject(error)),
      );
    });
  });
}

function resolveRustManifests(ownerDir: string) {
  const ownerManifest = path.join(ownerDir, "Cargo.toml");
  const genManifest = path.join(ownerDir, "gen", "Cargo.toml");
  return {
    ownerManifest,
    genManifest,
    hasOwner: fs.existsSync(ownerManifest),
    hasGen: fs.existsSync(genManifest),
  };
}

export async function runStrictCargoClippy(opts: {
  readonly targetFlags: readonly string[];
  readonly ownerDir: string;
  readonly clippyConfDir?: string;
  readonly denyLibPrint?: boolean;
  readonly subject: string;
  readonly testSubject: string;
  readonly signal?: AbortSignal;
}): Promise<StageOutcome | undefined> {
  const clippyEnv = opts.clippyConfDir ? { CLIPPY_CONF_DIR: opts.clippyConfDir } : undefined;
  if (opts.clippyConfDir) {
    const single = await runCargoCommand(
      ["clippy", ...opts.targetFlags, "--all-targets", "--", ...STRICT_CLIPPY_FLAGS],
      opts.ownerDir,
      clippyEnv,
      opts.signal,
    );
    if (!single.ok) {
      return {
        ok: false,
        summary: `${opts.subject} failed strict cargo clippy (--all-targets)`,
        detail: single.output,
        cacheable: false,
      };
    }
  } else {
    const strictClippy = await runCargoCommand(
      ["clippy", ...opts.targetFlags, "--lib", "--bins", "--", ...STRICT_CLIPPY_FLAGS],
      opts.ownerDir,
      undefined,
      opts.signal,
    );
    if (!strictClippy.ok) {
      return {
        ok: false,
        summary: `${opts.subject} failed strict cargo clippy (--lib --bins)`,
        detail: strictClippy.output,
        cacheable: false,
      };
    }
    const testsClippy = await runCargoCommand(
      ["clippy", ...opts.targetFlags, "--tests", "--", ...STRICT_CLIPPY_TEST_FALLBACK_FLAGS],
      opts.ownerDir,
      undefined,
      opts.signal,
    );
    if (!testsClippy.ok) {
      return {
        ok: false,
        summary: `${opts.testSubject} failed cargo clippy (--tests)`,
        detail: testsClippy.output,
        cacheable: false,
      };
    }
  }
  if (opts.denyLibPrint) {
    const libPrint = await runCargoCommand(
      ["clippy", ...opts.targetFlags, "--lib", "--", ...STRICT_CLIPPY_FLAGS, ...STRICT_CLIPPY_LIB_PRINT_FLAGS],
      opts.ownerDir,
      clippyEnv,
      opts.signal,
    );
    if (!libPrint.ok) {
      return {
        ok: false,
        summary: `${opts.subject} failed strict cargo clippy (--lib print bans)`,
        detail: libPrint.output,
        cacheable: false,
      };
    }
  }
  return undefined;
}

function resolveVerusTargetFiles(ownerDir: string): string[] {
  const ownerManifest = path.join(ownerDir, "Cargo.toml");
  const pickRoot = (dir: string): string | undefined => {
    const libRs = path.join(dir, "src", "lib.rs");
    if (fs.existsSync(libRs)) return libRs;
    const mainRs = path.join(dir, "src", "main.rs");
    if (fs.existsSync(mainRs)) return mainRs;
    return undefined;
  };
  if (fs.existsSync(ownerManifest) && isWorkspaceManifest(ownerManifest)) {
    const genDir = path.resolve(ownerDir, "gen");
    const targets: string[] = [];
    for (const memberDir of new Set([path.resolve(ownerDir), ...parseWorkspaceMemberDirs(ownerDir, ownerManifest)])) {
      if (path.resolve(memberDir) === genDir) continue;
      const rootFile = pickRoot(memberDir);
      if (rootFile) targets.push(rootFile);
    }
    if (targets.length > 0) return targets;
  }
  const single = pickRoot(ownerDir);
  return single ? [single] : [];
}

const KANI_HARNESS_RE = /#\[\s*(?:kani::proof\b|cfg\s*\(\s*kani\s*\))/;

function dirHasKaniHarnesses(dir: string, excludedAbsDirs: ReadonlySet<string> = new Set()): boolean {
  if (!fs.existsSync(dir)) return false;
  const resolvedDir = path.resolve(dir);
  for (const rel of collectOwnerFiles(resolvedDir, SKIP_DIRS, (name) => name.endsWith(".rs"))) {
    const abs = path.resolve(resolvedDir, rel);
    let excluded = false;
    for (const ex of excludedAbsDirs) {
      if (abs === ex || abs.startsWith(`${ex}${path.sep}`)) {
        excluded = true;
        break;
      }
    }
    if (excluded) continue;
    try {
      if (KANI_HARNESS_RE.test(fs.readFileSync(abs, "utf8"))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export interface KaniInvocation {
  readonly args: string[];
  readonly label: string;
}

export function resolveKaniTargetInvocations(ownerDir: string): KaniInvocation[] {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(ownerDir);
  const genDir = path.resolve(ownerDir, "gen");
  const invocations: KaniInvocation[] = [];

  if (hasOwner && isWorkspaceManifest(ownerManifest)) {
    const memberDirs = parseWorkspaceMemberDirs(ownerDir, ownerManifest);
    const excludedForRoot = new Set<string>([genDir, ...memberDirs.map((d) => path.resolve(d))]);
    const workspacePkgs: string[] = [];
    const seenPkgs = new Set<string>();
    const addPkg = (manifestPath: string) => {
      const pkg = readRawCargoPackageName(manifestPath);
      if (pkg && !seenPkgs.has(pkg)) {
        seenPkgs.add(pkg);
        workspacePkgs.push(pkg);
      }
    };
    const rootPkg = readRawCargoPackageName(ownerManifest);
    if (rootPkg && dirHasKaniHarnesses(ownerDir, excludedForRoot)) {
      addPkg(ownerManifest);
    }
    for (const memberDir of memberDirs) {
      if (dirHasKaniHarnesses(memberDir)) {
        addPkg(path.join(memberDir, "Cargo.toml"));
      }
    }
    for (const pkg of workspacePkgs) invocations.push({ args: ["kani", "-p", pkg], label: pkg });
    if (hasGen && !isGenInWorkspace(ownerDir, ownerManifest) && dirHasKaniHarnesses(genDir)) {
      invocations.push({
        args: ["kani", "--manifest-path", genManifest],
        label: readRawCargoPackageName(genManifest) ?? "gen",
      });
    }
    return invocations;
  }

  if (hasOwner && dirHasKaniHarnesses(ownerDir, new Set([genDir]))) {
    invocations.push({
      args: ["kani", "--manifest-path", ownerManifest],
      label: readRawCargoPackageName(ownerManifest) ?? "crate",
    });
  }
  if (hasGen && dirHasKaniHarnesses(genDir)) {
    invocations.push({
      args: ["kani", "--manifest-path", genManifest],
      label: readRawCargoPackageName(genManifest) ?? "gen",
    });
  }
  return invocations;
}

export async function runKaniOrVerusVerify(opts: {
  readonly mode: "kani" | "verus";
  readonly req: VerifyRequest;
  readonly kept: Awaited<ReturnType<typeof entry>> | undefined;
  readonly allowMissingLocally: boolean;
  readonly kaniArgs: string[];
  readonly kaniInvocations?: readonly KaniInvocation[];
  readonly kaniOrigins?: ReadonlyMap<string, string>;
}): Promise<StageOutcome> {
  const { mode, req, kept, allowMissingLocally, kaniArgs, kaniInvocations } = opts;
  if (mode === "kani") {
    if (!findRustBin("cargo-kani")) {
      const strict = !allowMissingLocally || Boolean(process.env.CI);
      return {
        ok: !strict,
        summary: strict
          ? "cargo-kani is not installed"
          : "Kani skipped (not installed; install with `cargo install --locked kani-verifier && cargo kani setup`)",
        detail: "Install Kani with `cargo install --locked kani-verifier && cargo kani setup`. Confirm `cargo kani --version` works from this owner.",
        cacheable: false,
      };
    }
    if (kaniInvocations !== undefined && kaniInvocations.length === 0) {
      return {
        ok: false,
        summary: "no Kani harnesses (#[cfg(kani)] / #[kani::proof]) found",
        detail: "Run `vibestack gen` for a model with transitions or laws, or add a #[kani::proof] harness in a workspace crate. Check that Cargo includes the crate.",
        cacheable: false,
      };
    }
    const runs = kaniInvocations ?? [{ args: kaniArgs, label: "" }];
    const genManifest = path.join(req.ownerDir, "gen", "Cargo.toml");
    const pkg = readRawCargoPackageName(genManifest);
    const generatedRun = ({ args }: KaniInvocation) => args.includes(genManifest) || Boolean(pkg && args.includes(pkg));
    const generated = runs.some(generatedRun);
    const expected = opts.kaniOrigins ?? (generated ? rustKaniOrigins(req.ownerDir, req.models) : new Map<string, string>());
    if (!generated && expected.size) {
      return {
        ok: false,
        summary: "Kani did not select the generated crate",
        detail: "Check the Cargo workspace membership of gen/Cargo.toml and regenerate the Rust target.",
        cacheable: false,
      };
    }
    const bounds = generated
      ? ' Generated harnesses check initialization, single transitions and laws. Symbolic strings are "", "a", "b". Symbolic collections hold at most one item and are empty beyond type depth 3 (root 0). Each opaque function accepts up to 32 distinct inputs. Guards may be unreachable within these bounds.'
        + (fs.existsSync(path.join(req.ownerDir, "gen", "src", "num.rs")) ? " The std/num.md BigInt laws have no Rust harness." : "")
      : "";
    const cached = kept && recall<number>(req.memory, kept);
    if (cached && Number.isSafeInteger(cached) && cached >= Math.max(expected.size, runs.length)) {
      return { ok: true, summary: `Kani verified ${cached} harnesses (cached).${bounds}`, detail: "", cacheable: true };
    }
    const labels: string[] = [];
    let verified = 0;
    for (const inv of runs) {
      const manifestIndex = inv.args.indexOf("--manifest-path");
      const dir = manifestIndex < 0 ? req.ownerDir : path.dirname(inv.args[manifestIndex + 1]!);
      const lock = path.join(dir, "Cargo.lock");
      const locked = req.frozen ? fileDigestIfExists(lock) : undefined;
      if (req.frozen) {
        if (!locked) return missingFrozenCargoLockOutcome(path.relative(req.ownerDir, lock));
        const tree = await runCargoCommand(["tree", "--locked", "--depth", "0", ...inv.args.slice(1)], req.ownerDir, undefined, req.memory.actionSignal);
        if (!tree.ok) return { ok: false, summary: "Cargo.lock validation failed before Kani", detail: tree.output, cacheable: false };
      }
      const args = [...inv.args, "--output-format", "terse"];
      const r = await runCargoCommand(args, req.ownerDir, undefined, req.memory.actionSignal);
      if (locked && locked !== fileDigestIfExists(lock)) {
        return { ok: false, summary: "Kani changed Cargo.lock under --frozen", detail: r.output, cacheable: false };
      }
      if (!r.ok) {
        const failures = [...r.output.matchAll(/^Verification failed for - (\S+)\s*$/gm)]
          .map((match) => match[1].replace(/^r#/, ""))
          .filter((name) => generatedRun(inv) && expected.has(name));
        const hints = failures.map((name) =>
          `${expected.get(name)}\n  cargo kani --manifest-path gen/Cargo.toml --exact --harness ${name}`);
        return {
          ok: false,
          summary: inv.label ? `Kani verification failed (${inv.label})` : "Kani verification failed",
          detail: [...hints, r.output].join("\n\n"),
          cacheable: false,
        };
      }
      const summary = /^Complete - ([1-9]\d*) successfully verified harnesses, 0 failures, (\d+) total\.$/m.exec(r.output);
      if (!summary || summary[1] !== summary[2]) {
        return {
          ok: false,
          summary: `Kani did not confirm any complete proof run${inv.label ? ` (${inv.label})` : ""}`,
          detail: `Check that #[kani::proof] functions are compiled under #[cfg(kani)] and remove any harness filters. Kani must report a positive count with zero failures.\n${r.output}`,
          cacheable: false,
        };
      }
      if (generatedRun(inv) && expected.size) {
        const checked = new Set([...r.output.matchAll(/^(?:Thread \d+: )?Checking harness (\S+)\.\.\.$/gm)]
          .map((match) => match[1].replace(/^r#/, "")));
        const missing = [...expected].filter(([name]) => !checked.has(name));
        if (missing.length || Number(summary[1]) < expected.size) {
          return {
            ok: false,
            summary: "Kani did not confirm every generated proof",
            detail: [
              "Remove harness filters from the Cargo Kani configuration and rerun the full check.",
              ...missing.map(([name, source]) => `Missing ${name} · ${source}`),
              r.output,
            ].join("\n"),
            cacheable: false,
          };
        }
      }
      verified += Number(summary[1]);
      if (inv.label) labels.push(inv.label);
    }
    if (kept) store(req.memory, kept, verified);
    return {
      ok: true,
      summary: `Kani verified ${verified} harnesses${labels.length ? ` (${labels.join(", ")})` : ""}.${bounds}`,
      detail: "",
      cacheable: true,
    };
  }

  const verusExe = findRustBin("verus");
  if (!verusExe) {
    const strict = !allowMissingLocally || Boolean(process.env.CI);
    return {
      ok: !strict,
      summary: strict ? "verus is not installed" : "Verus skipped (not installed)",
      detail: "Install Verus from https://github.com/verus-lang/verus and add it to PATH. Confirm `verus --version` works from this owner.",
      cacheable: false,
    };
  }
  const targetFiles = resolveVerusTargetFiles(req.ownerDir);
  if (targetFiles.length === 0) {
    return {
      ok: false,
      summary: "no src/lib.rs or src/main.rs found for Verus verification",
      detail: "Expose the Verus proofs through src/lib.rs or src/main.rs in a handwritten Rust crate. Check the Cargo workspace members.",
      cacheable: false,
    };
  }
  const cached = kept && recall<number>(req.memory, kept);
  if (cached && Number.isSafeInteger(cached) && cached > 0) {
    return { ok: true, summary: `Verus verified ${cached} functions (cached)`, detail: "", cacheable: true };
  }
  let verified = 0;
  for (const targetFile of targetFiles) {
    const args = path.basename(targetFile) === "lib.rs" ? ["--crate-type=lib", targetFile] : [targetFile];
    const result = await exec(verusExe, args, req.ownerDir, process.env, undefined, req.memory.actionSignal);
    const detail = `${result.stdout}\n${result.stderr}`.trim();
    const count = /^verification results:: ([1-9]\d*) verified, 0 errors$/m.exec(detail)?.[1];
    if (result.status !== 0 || result.stopped || !count) {
      const reason = result.status !== 0 || result.stopped ? "verification failed" : "did not confirm any verified functions";
      const hint = !count && result.status === 0 && !result.stopped
        ? "Include proof functions in a verus! block reachable from this crate root. Verus must report a positive verified count and zero errors."
        : "Resolve the Verus errors in this crate before rerunning the verification check.";
      return { ok: false, summary: `Verus ${reason} (${path.relative(req.ownerDir, targetFile)})`, detail: `${hint}\n${detail}`, cacheable: false };
    }
    verified += Number(count);
  }
  if (kept) store(req.memory, kept, verified);
  return { ok: true, summary: `Verus verified ${verified} functions`, detail: "", cacheable: true };
}

const RUST_ADVISORY_RE = /RUSTSEC-\d+-\d+|vulnerabilit(?:y|ies)\s+found|advisories\s+FAILED|\bCrate:\s|\bTitle:\s|\bunsound\b|\byanked\b/i;
const RUST_AUDIT_OFFLINE_RE = /couldn't fetch|failed to fetch|could not resolve|unable to connect|network|advisory[- ]db|git error|no advisory|couldn't open|failed to load advisory|offline/i;

function isRustAuditOfflineSkip(output: string): boolean {
  return !RUST_ADVISORY_RE.test(output) && RUST_AUDIT_OFFLINE_RE.test(output);
}

async function runRustAdvisoryTool(
  bin: string,
  args: string[],
  ownerDir: string,
  summary: string,
  required: boolean,
  signal?: AbortSignal,
): Promise<StageOutcome | undefined> {
  const r = await exec(bin, args, ownerDir, process.env, undefined, signal);
  const out = `${r.stdout}\n${r.stderr}${r.stopped ? `\n${r.stopped}` : ""}`.trim();
  if ((r.status !== 0 || r.stopped) && (required || !isRustAuditOfflineSkip(out))) {
    return { ok: false, summary, detail: out, cacheable: false };
  }
  return undefined;
}

async function runRustAuditCheck(
  ownerDir: string,
  signal?: AbortSignal,
  opts: { readonly required?: boolean; readonly requireDeny?: boolean } = {},
): Promise<StageOutcome | undefined> {
  const required = Boolean(opts.required);
  const requireDeny = Boolean(opts.requireDeny);
  const auditBin = findRustBin("cargo-audit");
  const denyBin = findRustBin("cargo-deny");

  if (requireDeny && !denyBin) {
    return {
      ok: false,
      summary: "cargo-deny is required by deny.toml but not installed",
      detail: "Install cargo-deny with `cargo install --locked cargo-deny` and rerun the advisory check.",
      cacheable: false,
    };
  }
  if (required && !auditBin && !denyBin) {
    return {
      ok: false,
      summary: "cargo-audit or cargo-deny is required but neither is installed",
      detail: "Install cargo-audit (`cargo install --locked cargo-audit`) or cargo-deny (`cargo install --locked cargo-deny`).",
      cacheable: false,
    };
  }

  if (auditBin) {
    const args = ["audit", ...(process.env.VIBESTACK_OFFLINE ? ["--no-fetch"] : [])];
    const failure = await runRustAdvisoryTool(auditBin, args, ownerDir, "Rust crate failed cargo audit", required, signal);
    if (failure) return failure;
  }

  if (denyBin && (!auditBin || requireDeny || fs.existsSync(path.join(ownerDir, "deny.toml")))) {
    const args = ["deny", "check", "advisories", ...(process.env.VIBESTACK_OFFLINE ? ["--offline"] : [])];
    const failure = await runRustAdvisoryTool(denyBin, args, ownerDir, "Rust crate failed cargo deny check advisories", required || requireDeny, signal);
    if (failure) return failure;
  }

  return undefined;
}

function buildRustTestEnv(mode: TestProfile): NodeJS.ProcessEnv | undefined {
  if (mode !== "nightly") return undefined;
  return {
    VIBESTACK_NIGHTLY: "1",
    PROPTEST_CASES: process.env.PROPTEST_CASES || NIGHTLY_PROPTEST_CASES,
  };
}

function appendRustWorkerArgs(args: string[], isNextest: boolean, maxWorkers: number | undefined): void {
  if (!maxWorkers || !Number.isInteger(maxWorkers) || maxWorkers < 1) return;
  const cap = (raw: string | undefined, automatic?: string) => {
    if (raw === undefined || raw === automatic) return String(maxWorkers);
    if (!/^[+-]?\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || !value || (value < 0 && !automatic)) return undefined;
    const limit = value < 0 ? Math.max(1, os.availableParallelism() + value) : value;
    return String(Math.min(maxWorkers, limit));
  };
  const builds = cap(process.env.CARGO_BUILD_JOBS, "default");
  const tests = isNextest ? cap(process.env.NEXTEST_TEST_THREADS, "num-cpus") : cap(process.env.RUST_TEST_THREADS);
  if (builds) args.push(isNextest ? "--build-jobs" : "-j", builds);
  if (tests) {
    if (isNextest) args.push("--test-threads", tests);
    else args.push("--", `--test-threads=${tests}`);
  }
}

function missingFrozenCargoLockOutcome(lockLabel = "Cargo.lock"): StageOutcome {
  return {
    ok: false,
    summary: `${lockLabel} is missing under --frozen`,
    detail: `Generate and commit ${lockLabel} (e.g. run \`cargo generate-lockfile\`) before running a frozen check.`,
    cacheable: false,
  };
}

async function typecheckRustOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(req.ownerDir);
  if (!hasOwner && !hasGen) return undefined;

  const frozen = Boolean(req.frozen);
  const skipFormat = isFormatSkipped(req.owner.stages);
  const skipAudit = req.owner.stages.audit === "skip";
  const auditRequired = !skipAudit && req.owner.stages.verify === "audit";
  const hasDenyToml = fs.existsSync(path.join(req.ownerDir, "deny.toml"));
  const hasCargoLock = hasOwner && fs.existsSync(path.join(req.ownerDir, "Cargo.lock"));
  if (frozen && hasOwner && !hasCargoLock) return missingFrozenCargoLockOutcome();
  if (auditRequired && hasOwner && !hasCargoLock) {
    return {
      ok: false,
      summary: "Cargo.lock is required for Rust advisory audit",
      detail: "Generate Cargo.lock before running `stages.verify = \"audit\"`.",
      cacheable: false,
    };
  }
  const useLocked = frozen && hasCargoLock;
  const liveAudit = !skipAudit && hasCargoLock &&
    Boolean(auditRequired || hasDenyToml || findRustBin("cargo-audit") || findRustBin("cargo-deny"));
  const audit = () => liveAudit
    ? runRustAuditCheck(req.ownerDir, req.memory.actionSignal, { required: auditRequired, requireDeny: hasDenyToml })
    : undefined;
  const fmtArgs = !skipFormat && hasOwner
    ? resolveUserCargoFmtArgs(req.ownerDir, ownerManifest)
    : undefined;
  const fp = await fingerprintRust(req.ownerDir, "types");
  const identified = Boolean(fp.version !== "unknown" && fp.extra?.cargo && fp.extra.clippy && (!fmtArgs || fp.extra.rustfmt));
  const inputs = rustInputs(req.ownerDir, "types", "normal");
  const kept = identified && inputs.key
    ? await entry(req.root, "types", req.dirPrefix, {
      format: "rust-types-v6",
      fp: JSON.stringify(fp),
      inputs: inputs.key,
      skipFormat: String(skipFormat),
      frozen: String(frozen),
    })
    : undefined;
  const success = () => rustOutcome({
    ok: true,
    summary: "Rust crate passes policy lint and cargo clippy",
    detail: "",
    cacheable: !liveAudit,
  }, inputs, identified);
  if (kept && recall<boolean>(req.memory, kept)) return (await audit()) ?? success();

  const targetFlags = [
    ...(hasOwner
      ? (isWorkspaceManifest(ownerManifest) ? ["--workspace"] : ["--manifest-path", ownerManifest])
      : ["--manifest-path", genManifest]),
    ...(useLocked ? ["--locked"] : []),
  ];

  if (fmtArgs && !findRustBin("rustfmt")) {
    return {
      ok: false,
      summary: "rustfmt is not installed",
      detail: "Install rustfmt with `rustup component add rustfmt` in the active Rust toolchain.",
      cacheable: false,
    };
  }
  const clippyConfDir = ensureClippyConfDir(req.root, req.ownerDir);
  const denyLibPrint = hasRustLibTarget(req.ownerDir, ownerManifest, hasOwner, hasGen);

  const [policyFailure, fmtRes, clippyFailure, auditFailure] = await Promise.all([
    policyLintStageFailure(req.ownerDir, "rust"),
    fmtArgs ? runCargoCommand(fmtArgs, req.ownerDir, undefined, req.memory.actionSignal) : Promise.resolve(undefined),
    runStrictCargoClippy({
      targetFlags,
      ownerDir: req.ownerDir,
      clippyConfDir,
      denyLibPrint,
      subject: "Rust crate",
      testSubject: "Rust tests",
      signal: req.memory.actionSignal,
    }),
    audit(),
  ]);

  if (policyFailure) return policyFailure;
  if (fmtRes && !fmtRes.ok) {
    return {
      ok: false,
      summary: "Rust crate failed cargo fmt --check",
      detail: fmtRes.output,
      cacheable: false,
    };
  }
  if (clippyFailure) return clippyFailure;
  if (kept) store(req.memory, kept, true);
  return auditFailure ?? success();
}

function rustTestSubcommand(): string[] {
  return findRustBin("cargo-nextest") ? ["nextest", "run", "--no-tests=warn"] : ["test"];
}

function rustTestEvidence(output: string, nextest: boolean) {
  const plain = stripVTControlCharacters(output);
  const result = nextest
    ? /^ *Summary +\[[^\]]+\] +\d+ tests? run: (\d+) passed\b/gm
    : /^test result: ok\. (\d+) passed; 0 failed;/gm;
  const passed = [...plain.matchAll(result)].reduce((n, m) => n + Number(m[1]), 0);
  const names = nextest
    ? /^ *(?:PASS|LEAK|FLAKY(?: \d+\/\d+)?|TRY \d+ PASS) +\[.*\] .+ (\w+)$/gm
    : /^test (\w+) \.\.\. ok$/gm;
  return { passed, names: new Set([...plain.matchAll(names)].map((m) => m[1])) };
}

function rustProjectTests(ownerDir: string, files: ReadonlySet<string>, properties: readonly string[]) {
  const genPrefix = `${path.resolve(ownerDir, "gen")}${path.sep}`;
  let authored = false;
  let collision = false;
  for (const file of files) {
    if (path.resolve(file).startsWith(genPrefix)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (!authored && text.includes("test")) authored = /#\s*\[\s*(?:\w+::)*(?:test|rstest|test_case|proptest)\s*[\](]/.test(rustCodeLines(text).join("\n"));
    if (!collision) collision = properties.some((name) => text.includes(name));
    if (authored && (collision || !properties.length)) break;
  }
  return { authored, collision };
}

async function testRustOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  const { ownerManifest, genManifest, hasOwner, hasGen } = resolveRustManifests(req.ownerDir);
  const wantsProptest = req.owner.faces.proptest !== false;
  const propertyFile = path.join(req.ownerDir, "gen", "tests", "properties.rs");
  const hasGenProps = hasGen && wantsProptest && fs.existsSync(propertyFile);
  if (!hasOwner && !hasGenProps) return undefined;

  const frozen = Boolean(req.frozen);
  const hasCargoLock = hasOwner && fs.existsSync(path.join(req.ownerDir, "Cargo.lock"));
  if (frozen && hasOwner && !hasCargoLock) return missingFrozenCargoLockOutcome();
  const useLocked = frozen && hasCargoLock;
  const testEnv = buildRustTestEnv(req.mode);

  const subcmd = rustTestSubcommand();
  const isNextest = subcmd[0] === "nextest";
  const fp = await fingerprintRust(req.ownerDir, "tests");
  const identified = Boolean(fp.version !== "unknown" && fp.extra?.cargo && (!isNextest || fp.extra.nextest));
  const inputs = rustInputs(req.ownerDir, "tests", req.mode);
  const key = inputs.key;
  const kept = !req.fresh && identified && key
    ? await withTestsTools(false, () => entry(req.root, "tests", req.dirPrefix, {
      format: "rust-tests-v7",
      fp: JSON.stringify(fp),
      inputs: key,
      mode: req.mode,
      proptest: String(wantsProptest),
      proptestCases: testEnv?.PROPTEST_CASES ?? "",
      frozen: String(frozen),
    }, false))
    : undefined;
  const cached = kept && recall<number>(req.memory, kept);
  if (cached && Number.isSafeInteger(cached) && cached > 0) {
    return rustOutcome({ ok: true, summary: `Rust tests pass (cached, ${cached} passed)`, detail: "", cacheable: true }, inputs, identified);
  }

  const isWorkspace = hasOwner && isWorkspaceManifest(ownerManifest);
  const genIncludedInWorkspace = isWorkspace && isGenInWorkspace(req.ownerDir, ownerManifest);
  const hasDoctests = hasOwner && workspaceHasDoctests(req.ownerDir, inputs.files);
  const properties = hasGenProps ? [...fs.readFileSync(propertyFile, "utf8").matchAll(/#\[test\]\s*fn (\w+)\(/g)].map((m) => m[1]) : [];
  const project = rustProjectTests(req.ownerDir, inputs.code, genIncludedInWorkspace ? properties : []);
  const separate = project.collision && readRawCargoPackageName(genManifest);
  if (project.collision && !separate) {
    return { ok: false, summary: "Cannot identify the generated property test package", detail: "Rerun vibestack gen to restore gen/Cargo.toml.", cacheable: false };
  }
  let authored = 0;
  const confirmed = new Set<string>();
  const count = (output: string, generated: boolean) => {
    const { passed, names } = rustTestEvidence(output, isNextest);
    if (generated) for (const name of properties) if (names.has(name)) confirmed.add(name);
    const replay = generated && names.has("replay_traces") ? 1 : 0;
    authored += passed - confirmed.size - replay;
  };

  if (hasOwner) {
    const args = isWorkspace ? [...subcmd, "--workspace"] : [...subcmd, "--manifest-path", ownerManifest];
    if (separate) args.push("--exclude", separate);
    if (useLocked) args.push("--locked");
    if (!isNextest && !hasDoctests) {
      args.push("--all-targets");
    }
    if (isNextest && genIncludedInWorkspace) args.push("--status-level", "pass");
    appendRustWorkerArgs(args, isNextest, req.maxWorkers);
    const r = await runCargoCommand(args, req.ownerDir, testEnv, req.memory.actionSignal);
    if (!r.ok) {
      return { ok: false, summary: "Rust tests failed", detail: r.output, cacheable: false };
    }
    count(r.output, genIncludedInWorkspace && !separate);
    if (isNextest && hasDoctests) {
      const docArgs = isWorkspace ? ["test", "--workspace", "--doc"] : ["test", "--manifest-path", ownerManifest, "--doc"];
      if (useLocked) docArgs.push("--locked");
      appendRustWorkerArgs(docArgs, false, req.maxWorkers);
      const docRes = await runCargoCommand(docArgs, req.ownerDir, testEnv, req.memory.actionSignal);
      if (!docRes.ok) {
        return { ok: false, summary: "Rust doctests failed", detail: docRes.output, cacheable: false };
      }
      authored += rustTestEvidence(docRes.output, false).passed;
    }
  }

  if (hasGenProps && (!genIncludedInWorkspace || separate)) {
    const hasGenLock = genIncludedInWorkspace ? hasCargoLock : fs.existsSync(path.join(req.ownerDir, "gen", "Cargo.lock"));
    if (frozen && !hasGenLock) return missingFrozenCargoLockOutcome("gen/Cargo.lock");
    const genArgs = [...subcmd, "--manifest-path", genManifest, ...(frozen && hasGenLock ? ["--locked"] : [])];
    if (!separate) genArgs.push("--test", "properties");
    else if (!isNextest && !hasDoctests) genArgs.push("--all-targets");
    if (isNextest) genArgs.push("--status-level", "pass");
    appendRustWorkerArgs(genArgs, isNextest, req.maxWorkers);
    const propRes = await runCargoCommand(genArgs, req.ownerDir, testEnv, req.memory.actionSignal);
    if (!propRes.ok) {
      return { ok: false, summary: "Rust generated property tests failed", detail: propRes.output, cacheable: false };
    }
    count(propRes.output, true);
  }

  if (hasGenProps && (!properties.length || confirmed.size !== properties.length)) {
    const missing = properties.filter((name) => !confirmed.has(name));
    return {
      ok: false, summary: "Rust did not confirm every generated property test",
      detail: `Check the Cargo test targets and nextest profile filters. Rerun vibestack gen if the property suite is missing.\n${missing.join("\n")}`,
      cacheable: false,
    };
  }
  const passed = authored + confirmed.size;
  if (authored < 0 || !passed || (!authored && hasOwner && project.authored)) {
    return {
      ok: false, summary: "Rust did not confirm execution of project tests",
      detail: "Check for ignored tests, Cargo target settings and nextest profile filters. Ensure at least one project test or doctest runs.",
      cacheable: false,
    };
  }
  if (kept) store(req.memory, kept, passed);
  return rustOutcome({
    ok: true,
    summary: `Rust tests pass${isNextest ? (hasDoctests ? " (nextest + doctests)" : " (nextest)") : ""} · ${passed} passed`,
    detail: "",
    cacheable: true,
  }, inputs, identified);
}

async function verifyRustOwner(req: VerifyRequest): Promise<StageOutcome | undefined> {
  const mode = req.owner.stages.verify;
  if (mode !== "kani" && mode !== "verus" && mode !== "audit") return undefined;

  if (mode === "audit") {
    if (!fs.existsSync(path.join(req.ownerDir, "Cargo.lock"))) {
      return {
        ok: false,
        summary: "Cargo.lock is required for Rust advisory audit",
        detail: "Generate Cargo.lock before running `stages.verify = \"audit\"`.",
        cacheable: false,
      };
    }
    const failure = await runRustAuditCheck(req.ownerDir, req.memory.actionSignal, {
      required: true,
      requireDeny: fs.existsSync(path.join(req.ownerDir, "deny.toml")),
    });
    if (failure) return failure;
    return { ok: true, summary: "Rust advisories verified", detail: "", cacheable: false };
  }
  const fp = await fingerprintRust(req.ownerDir, mode);
  const identified = Boolean(fp.extra?.[mode] && (mode !== "kani" || (fp.extra.cargo && fp.version !== "unknown")));
  const inputs = rustInputs(req.ownerDir, "types", "normal");
  const kaniInvocations = mode === "kani" ? resolveKaniTargetInvocations(req.ownerDir) : undefined;
  const kaniOrigins = mode === "kani" ? rustKaniOrigins(req.ownerDir, req.models) : undefined;
  const kept = identified && inputs.key
    ? await entry(req.root, "action", `rust-verify:${req.dirPrefix}`, {
      format: mode === "kani" ? "rust-verify-kani-v4" : "rust-verify-verus-v3",
      frozen: String(Boolean(req.frozen)),
      fp: JSON.stringify(fp),
      inputs: inputs.key,
      ...(kaniInvocations && kaniOrigins ? {
        kaniTargets: JSON.stringify(kaniInvocations.map(({ args }) => args.map((arg) =>
          path.isAbsolute(arg) ? path.relative(req.ownerDir, arg).replaceAll(path.sep, "/") : arg))),
        proofs: JSON.stringify([...kaniOrigins.keys()].sort()),
      } : {}),
    }, false)
    : undefined;
  const ownerManifest = path.join(req.ownerDir, "Cargo.toml");
  const kaniArgs = fs.existsSync(ownerManifest) && isWorkspaceManifest(ownerManifest) ? ["kani", "--workspace"] : ["kani"];
  const result = await runKaniOrVerusVerify({ mode, req, kept, allowMissingLocally: false, kaniArgs, kaniInvocations, kaniOrigins });
  return rustOutcome(result, inputs, identified);
}

export const rustTarget: TargetBackend = {
  id: "rust",
  label: "Rust",
  mode: "native-core",
  extensions: RUST_EXTENSIONS,
  manifestFiles: RUST_MANIFESTS,
  lockFiles: RUST_LOCKFILES,
  ignoreDirs: RUST_IGNORE_DIRS,
  emitOwner: emitRustOwner,
  replay: replayRustOwner,
  typecheck: typecheckRustOwner,
  runTests: testRustOwner,
  verify: verifyRustOwner,
  fingerprint: (ownerDir) => fingerprintRust(ownerDir),
  fastStamps: rustFastStamps,
  exploreFingerprint: rustExploreFingerprint,
  inputFingerprint: (ownerDir, kind, mode) => rustInputs(ownerDir, kind, mode).key,
  isTestFile: isRustTestFile,
};
