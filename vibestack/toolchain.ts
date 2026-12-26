import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { detectOwnerLang, loadConfig, ownerConfigsFor, type TargetLang } from "./config.ts";
import { executableDigest, InstallationChanged, isRestoredCiCache, lasting } from "./installed.ts";
import { exec, findDafny, formatStamp, NEEDS_DAFNY, onPath, stamp } from "./run.ts";
import { vibestackCommand } from "./skill-links.ts";
import { PYTHON_BINS, RUST_BINS, rustSettingsFiles, targetEnvironment } from "./targets/stamps.ts";
import type { TargetBackend, TargetFingerprint } from "./targets/types.ts";

type Stamps = Iterable<readonly [string, string]>;
export type ParsedStamp = readonly [file: string, empty: boolean, dev: bigint, ino: bigint, size: bigint, mtimeNs: bigint, ctimeNs: bigint, ownerMode: bigint];
export type GroupedStamps = [dir: string, entries: [name: string, stamp: string][]][];

export function encodeStamps(entries: Stamps): GroupedStamps {
  const byDir = new Map<string, [string, string][]>();
  for (const [file, value] of entries) {
    const dir = path.dirname(file);
    const name = path.basename(file);
    const list = byDir.get(dir);
    if (list) list.push([name, value]);
    else byDir.set(dir, [[name, value]]);
  }
  return [...byDir.entries()];
}

export function decodeStamps(value: unknown): [string, string][] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: [string, string][] = [];
  for (const group of value) {
    if (!Array.isArray(group) || group.length !== 2 || typeof group[0] !== "string" || !Array.isArray(group[1])) return undefined;
    const [dir, entries] = group;
    for (const item of entries) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || typeof item[1] !== "string") return undefined;
      out.push([path.join(dir, item[0]), item[1]]);
    }
  }
  return out;
}

export function fileStamp(file: string, follow = true): string {
  try {
    const stat = (follow ? fs.statSync : fs.lstatSync)(file, { bigint: true, throwIfNoEntry: false });
    return stat ? formatStamp(stat) : "";
  } catch {
    return "";
  }
}

export function parseStamps(entries: Stamps): ParsedStamp[] {
  const out: ParsedStamp[] = [];
  for (const [file, expected] of entries) {
    if (!expected) {
      out.push([file, true, 0n, 0n, 0n, 0n, 0n, 0n]);
      continue;
    }
    const parts = expected.split(":");
    if (parts.length !== 6) {
      out.push([file, false, -1n, -1n, -1n, -1n, -1n, -1n]);
      continue;
    }
    try {
      out.push([file, false, BigInt(parts[0]), BigInt(parts[1]), BigInt(parts[2]), BigInt(parts[3]), BigInt(parts[4]), BigInt(parts[5])]);
    } catch {
      out.push([file, false, -1n, -1n, -1n, -1n, -1n, -1n]);
    }
  }
  return out;
}

export function sameParsed(entries: readonly ParsedStamp[], follow: boolean): boolean {
  const statFn = follow ? fs.statSync : fs.lstatSync;
  const allowRestored = isRestoredCiCache();
  for (let i = 0; i < entries.length; i++) {
    const [file, empty, dev, ino, size, mtimeNs, ctimeNs, ownerMode] = entries[i];
    let stat: fs.BigIntStats | undefined;
    try { stat = statFn(file, { bigint: true, throwIfNoEntry: false }); } catch { stat = undefined; }
    if (empty) { if (stat !== undefined) return false; }
    else if (!stat || (stat.mode & 0o700n) !== ownerMode) return false;
    else if (stat.dev === dev && stat.ino === ino) {
      if (stat.size !== size || stat.mtimeNs !== mtimeNs || stat.ctimeNs !== ctimeNs) return false;
    } else if (!allowRestored) {
      return false;
    } else {
      if (stat.size !== size) return false;
      if (stat.mtimeNs !== mtimeNs) {
        const secMatch = (stat.mtimeNs % 1_000_000_000n === 0n && stat.mtimeNs === (mtimeNs / 1_000_000_000n) * 1_000_000_000n)
          || (mtimeNs % 1_000_000_000n === 0n && mtimeNs === (stat.mtimeNs / 1_000_000_000n) * 1_000_000_000n);
        if (!secMatch) return false;
      }
    }
  }
  return true;
}

export const sameFiles = (files: Stamps, links: Stamps) => sameParsed(parseStamps(files), true) && sameParsed(parseStamps(links), false);

/** `credentials` is turbo-cache.json: a box's copy holds a `boxToken` in place of the machine's `writeToken`. */
export function cacheEndpointText(endpoint: string | undefined): string {
  const spelled = (endpoint ?? "").replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
  try {
    const url = new URL(spelled);
    url.hostname = url.hostname.replace(/[\u3002\uff0e\uff61]/g, ".").replace(/\.$/, "").toLowerCase();
    return url.toString().replace(/\/+$/, "");
  } catch {
    return spelled.replace(/\/+$/, "").toLowerCase();
  }
}

export function cacheCredentials(env: NodeJS.ProcessEnv, args: string[], declared: string | undefined, credentials: { apiUrl: string; writeToken?: string; boxToken?: string }): NodeJS.ProcessEnv {
  const tokenText = (token: string | undefined): string => (token ?? "").replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
  const token = tokenText(credentials.writeToken) || tokenText(credentials.boxToken);
  const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
  const supplied = (name: string) => options.some((arg) => arg === name || arg.startsWith(`${name}=`));
  let endpoint = tokenText(env.TURBO_API) || declared;
  for (const [index, arg] of options.entries()) {
    if (arg === "--api") endpoint = options[index + 1];
    else if (arg.startsWith("--api=")) endpoint = arg.slice("--api=".length);
  }
  const apiUrl = cacheEndpointText(credentials.apiUrl);
  return { ...env, ...token && !tokenText(env.TURBO_TOKEN) && !supplied("--token") && cacheEndpointText(endpoint) === apiUrl
    ? { TURBO_API: apiUrl, TURBO_TOKEN: token } : {} };
}

const packageVersions = new Map<string, { file: string; stamp: string; version: string }>();
export function packageVersion(dep: string): string {
  const known = packageVersions.get(dep);
  if (known) {
    try {
      if (stamp([known.file]) === known.stamp) return known.version;
    } catch { /* search again below */ }
  }
  for (let dir = import.meta.dirname; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const file = path.join(dir, "node_modules", dep, "package.json");
    if (fs.existsSync(file)) {
      const version = `${dep}@${JSON.parse(fs.readFileSync(file, "utf8")).version}`;
      packageVersions.set(dep, { file, stamp: stamp([file]), version });
      return version;
    }
  }
  return dep;
}

export function parsedFromStat(file: string, stat: fs.BigIntStats | undefined): ParsedStamp {
  return stat
    ? [file, false, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode & 0o700n]
    : [file, true, 0n, 0n, 0n, 0n, 0n, 0n];
}

function recordStat(file: string, follow: boolean, target: Map<string, ParsedStamp>): string {
  let stat: fs.BigIntStats | undefined;
  try { stat = (follow ? fs.statSync : fs.lstatSync)(file, { bigint: true, throwIfNoEntry: false }); } catch { stat = undefined; }
  target.set(file, parsedFromStat(file, stat));
  return stat ? formatStamp(stat) : "";
}

function treeFiles(directory: string, layout?: Map<string, ParsedStamp>, layoutHash?: ReturnType<typeof createHash>): string[] {
  const addLayout = (file: string, stat: fs.BigIntStats | undefined) => {
    if (!layout || layout.has(file)) return;
    layout.set(file, parsedFromStat(file, stat));
    layoutHash?.update(`${file}\0${stat ? formatStamp(stat) : ""}\0`);
  };
  const rootReal = fs.realpathSync(directory);
  if (layout) {
    addLayout(directory, fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false }));
    if (rootReal !== directory) addLayout(rootReal, fs.lstatSync(rootReal, { bigint: true, throwIfNoEntry: false }));
  }
  const files: string[] = [];
  const walk = (dir: string, ancestors: Set<string>) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (layout) {
          let lstat: fs.BigIntStats | undefined;
          try { lstat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }); } catch { lstat = undefined; }
          addLayout(file, lstat);
        }
      }
      if (entry.isDirectory()) {
        let realSub: string | undefined;
        try { realSub = fs.realpathSync(file); } catch { realSub = undefined; }
        if (realSub && !ancestors.has(realSub)) walk(file, new Set(ancestors).add(realSub));
        continue;
      }
      if (entry.isSymbolicLink()) {
        let linked: fs.BigIntStats | undefined;
        try { linked = fs.statSync(file, { bigint: true, throwIfNoEntry: false }); } catch { linked = undefined; }
        if (!linked) continue;
        if (linked.isDirectory()) {
          let realSub: string | undefined;
          try { realSub = fs.realpathSync(file); } catch { realSub = undefined; }
          if (realSub) {
            if (layout) addLayout(realSub, linked);
            if (!ancestors.has(realSub)) walk(file, new Set(ancestors).add(realSub));
          }
        } else if (linked.isFile()) {
          files.push(path.relative(directory, file).split(path.sep).join("/"));
        }
        continue;
      }
      if (entry.isFile()) files.push(path.relative(directory, file).split(path.sep).join("/"));
    }
  };
  walk(directory, new Set([rootReal]));
  return files.sort();
}

function portableStampPart(raw: string): string {
  const parts = raw.split(":");
  if (parts.length !== 6) return raw;
  try {
    return `${parts[2]}:${BigInt(parts[3]) / 1_000_000_000n}:${parts[5]}`;
  } catch {
    return raw;
  }
}

function aggregateRestorableStamp(anchor: string, items: readonly [string, string][]): string {
  const exactHash = createHash("sha256");
  const portableHash = createHash("sha256");
  for (const [name, raw] of items) {
    exactHash.update(`${name}\0${raw}\0`);
    portableHash.update(`${name}\0${portableStampPart(raw)}\0`);
  }
  const anchorStat = fs.statSync(anchor, { bigint: true, throwIfNoEntry: false });
  const dev = anchorStat ? anchorStat.dev : 0n;
  const ino = anchorStat ? anchorStat.ino : 0n;
  return `${dev}:${ino}:${portableHash.digest("hex")}:0:${exactHash.digest("hex")}`;
}

function treeDigest(directory: string, files = treeFiles(directory), stamps?: ReadonlyMap<string, string>, onCompute?: () => void) {
  const combined = aggregateRestorableStamp(directory, files.map((file): [string, string] => {
    const full = path.join(directory, file);
    return [file, stamps?.get(full) ?? fileStamp(full)];
  }));
  const { value, keep } = lasting(`tree-digest ${directory}`, [directory], combined);
  if (value !== undefined) return value;
  onCompute?.();
  const contentHash = createHash("sha256");
  for (const file of files) {
    const full = path.join(directory, file);
    contentHash.update(`${file}\0${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}\0`);
  }
  return keep(contentHash.digest("hex"));
}

function readShebangHead(file: string): string | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const magic = Buffer.allocUnsafe(2);
    if (fs.readSync(fd, magic, 0, 2, 0) < 2 || magic[0] !== 0x23 || magic[1] !== 0x21) return undefined;
    const chunk = Buffer.allocUnsafe(4094);
    const read = fs.readSync(fd, chunk, 0, chunk.byteLength, 2);
    if (read < chunk.byteLength) return `#!${chunk.subarray(0, read).toString("utf8")}`;
  } finally {
    fs.closeSync(fd);
  }
  return fs.readFileSync(file, "utf8");
}

function followLauncherChain(real: string, selectedFiles: string[]): string[] {
  const launchers = [real];
  for (;;) {
    const head = readShebangHead(launchers[launchers.length - 1]);
    const match = head?.match(/\bexec\s+(?:"([^"\n]*[\\/]dotnet(?:\.exe)?)"|'([^'\n]*[\\/]dotnet(?:\.exe)?)'|([^\s"'`\n]*[\\/]dotnet(?:\.exe)?))/);
    const next = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!next) break;
    selectedFiles.push(next);
    launchers.push(fs.realpathSync(next));
    fs.accessSync(launchers[launchers.length - 1], fs.constants.X_OK);
    if (launchers.length > 5) throw new Error("Dafny's runtime launcher chain does not terminate");
  }
  return launchers;
}

function dafnyInstallation(knownLauncher = findDafny()) {
  const launcher = knownLauncher;
  if (!launcher) throw new Error("Dafny is not on PATH or in ~/.cache/vibestack/dafny/4.11; the task cache needs its toolchain fingerprint");
  const real = fs.realpathSync(launcher);
  const locations = [path.dirname(real), path.resolve(path.dirname(real), "../libexec")];
  const selectedFiles = [launcher, ...locations.map((dir) => path.join(dir, "Dafny.dll"))];
  const assemblies = locations.find((dir) => fs.existsSync(path.join(dir, "Dafny.dll")));
  if (!assemblies) throw new Error("Dafny.dll is not beside Dafny or in ../libexec; the task cache cannot fingerprint this installation");
  const launchers = followLauncherChain(real, selectedFiles);
  const runtimeDirs = ["host", "shared"].map((dir) => path.join(path.dirname(launchers[launchers.length - 1]), dir));
  selectedFiles.push(...runtimeDirs);
  const runtime = runtimeDirs.filter((dir) => fs.existsSync(dir));
  if (!runtime.length && !fs.existsSync(path.join(assemblies, "System.Private.CoreLib.dll")))
    throw new Error("Dafny's external .NET runtime cannot be fingerprinted; use a self-contained release or an explicit dotnet launcher");
  return { launcher, launchers, assemblies, runtime, selectedFiles };
}

export interface DafnyInstall {
  launchers: string[];
  assemblies: string;
  runtime: string[];
  trees: Map<string, string[]>;
  files: string[];
  stamps: Map<string, string>;
  at: string;
  unchanged: () => boolean;
}

const dafnySaid = (version: string | undefined, stopped?: string, out = "") => {
  const problem = !version ? `Dafny could not be run (${out.trim().split("\n")[0] || "it printed no version"})`
    : !version.startsWith("4.11.") ? `this is Dafny ${version}, and LemmaScript targets Dafny 4.11.x` : undefined;
  return { version, problem: stopped ?? (problem && `${problem}: ${NEEDS_DAFNY}`) };
};

export function readDafnyInstallation(): DafnyInstall | { at: string; files?: undefined } {
  try {
    const { launcher, launchers, assemblies, runtime, selectedFiles } = dafnyInstallation();
    const layout = new Map<string, ParsedStamp>();
    const atHash = createHash("sha256");
    for (const file of selectedFiles) {
      if (!layout.has(file)) atHash.update(`${file}\0${recordStat(file, false, layout)}\0`);
      for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        if (layout.has(dir)) continue;
        const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) {
          layout.set(dir, parsedFromStat(dir, stat));
          atHash.update(`${dir}\0${formatStamp(stat)}\0`);
        }
      }
    }
    const trees = new Map<string, string[]>([assemblies, ...runtime].map((dir) => [dir, treeFiles(dir, layout, atHash)]));
    const files = [...launchers, ...[...trees.entries()].flatMap(([dir, entries]) => entries.map((f) => path.join(dir, f)))];
    const stamps = new Map<string, string>();
    const parsedStamps: ParsedStamp[] = [];
    try {
      for (const file of files) {
        const stat = fs.statSync(file, { bigint: true });
        const formatted = formatStamp(stat);
        stamps.set(file, formatted);
        parsedStamps.push(parsedFromStat(file, stat));
        atHash.update(`${file}\0${formatted}\0`);
      }
      const parsedLayout = [...layout.values()];
      return { launchers, assemblies, runtime, trees, files, stamps, at: atHash.digest("hex"),
        unchanged: () => findDafny() === launcher && sameParsed(parsedStamps, true) && sameParsed(parsedLayout, false) };
    } catch (e) {
      return { at: (e as Error).message };
    }
  } catch {
    return { at: "" };
  }
}

async function queryDafnyVersion(executable: string, installed: ReturnType<typeof lasting> | undefined, onCompute?: () => void): Promise<{ version?: string; problem?: string }> {
  if (installed?.value) return dafnySaid(installed.value);
  onCompute?.();
  const r = await exec(executable, ["--version"], process.cwd());
  const version = r.status === 0 ? r.stdout.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
  if (version && !r.stopped) installed?.keep(version);
  return dafnySaid(version, r.stopped, `${r.stdout}${r.stderr}`);
}

export async function readDafnyVersion(inst: DafnyInstall | undefined, onCompute?: () => void): Promise<{ version?: string; problem?: string }> {
  try {
    let installed: ReturnType<typeof lasting> | undefined;
    if (inst) {
      const combined = aggregateRestorableStamp(inst.files[0], inst.files.map((f): [string, string] => [f, inst.stamps.get(f)!]));
      installed = lasting(`dafny --version ${inst.files[0]}`, [inst.files[0]], combined);
    }
    return await queryDafnyVersion(inst?.launchers[0] ?? findDafny() ?? "dafny", installed, onCompute);
  } catch (e) {
    return { problem: `Dafny could not be run (${(e as Error).message}): ${NEEDS_DAFNY}` };
  }
}

export async function readDafnyVersionFast(): Promise<{ version?: string; problem?: string }> {
  try {
    const launcher = findDafny();
    if (!launcher) return dafnySaid(undefined, undefined, "not found on PATH");
    const real = fs.realpathSync(launcher);
    const locations = [path.dirname(real), path.resolve(path.dirname(real), "../libexec")];
    const dll = locations.map((dir) => path.join(dir, "Dafny.dll")).find((file) => fs.existsSync(file));
    const watched = dll ? [launcher, real, dll] : [launcher, real];
    const chain = followLauncherChain(real, watched);
    for (const target of chain.slice(1)) watched.push(target);
    if (dll && chain.length === 1) {
      const dotnet = onPath("dotnet");
      if (dotnet) {
        watched.push(dotnet);
        try { watched.push(fs.realpathSync(dotnet)); } catch { /* ignore */ }
      }
    }
    const installed = lasting(`dafny --version-fast ${real}`, [real], stamp(watched));
    return await queryDafnyVersion(real, installed);
  } catch (e) {
    return { problem: `Dafny could not be run (${(e as Error).message}): ${NEEDS_DAFNY}` };
  }
}

export async function readDafnyIdentity(inst: DafnyInstall | undefined, onCompute?: () => void) {
  const { launchers, assemblies, runtime } = inst ?? dafnyInstallation();
  return {
    version: (await readDafnyVersion(inst, onCompute)).version,
    launchers: launchers.map((file) => executableDigest(file, inst?.stamps.get(file))),
    assemblies: treeDigest(assemblies, inst?.trees.get(assemblies), inst?.stamps, onCompute),
    runtime: runtime.map((dir) => [path.basename(dir), treeDigest(dir, inst?.trees.get(dir), inst?.stamps, onCompute)]),
  };
}

class SolverUnavailable extends Error {}

/**
 * The solvers a proof may run, in a fixed order: those bundled with the Dafny in use, which is the managed one of
 * `vibestack doctor --install-dafny` once installed (run.ts, `findDafny`), the one Dafny 4.11 is tested with first; then
 * the one installed beside Dafny's launcher, as a package manager installs Dafny's solver with it; and last the one the
 * PATH finds. The first is taken, and its version and bytes are part of every proof's key (cache.ts, `verifierIdentity`).
 */
export function solverCandidates(knownDafny?: string | null): string[] {
  const dafny = knownDafny === undefined ? findDafny() : knownDafny ?? undefined;
  const fromPath = onPath("z3");
  if (!dafny) return fromPath ? [fromPath] : [];
  let real: string;
  try { real = fs.realpathSync(dafny); } catch { return fromPath ? [fromPath] : []; }
  const preferred = (name: string) => name.includes("4.12.1") ? 0 : name.includes("4.8.5") ? 1 : 2;
  const bundled = [path.dirname(real), path.join(path.dirname(real), "..", "libexec")].map((dir) => path.join(dir, "z3", "bin")).filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir).filter((name) => /^z3(-\d+(\.\d+)*)?(\.exe)?$/.test(name))
      .sort((a, b) => preferred(a) - preferred(b) || a.localeCompare(b)).map((name) => path.join(dir, name)));
  const beside = path.join(path.dirname(dafny), process.platform === "win32" ? "z3.exe" : "z3");
  const besideOk = (() => {
    if (!fs.statSync(beside, { throwIfNoEntry: false })?.isFile()) return false;
    if (process.platform === "win32") return true;
    try { fs.accessSync(beside, fs.constants.X_OK); return true; } catch { return false; }
  })();
  return [...bundled, ...(besideOk ? [beside] : []), ...fromPath ? [fromPath] : []];
}

export const solverStamp = (candidates: string[]) => JSON.stringify(candidates.map((file) => [file, fileStamp(file), fileStamp(file, false)]));

/**
 * The solver a proof runs: the first of `solverCandidates`, by where it is alone. One that cannot say its version, as a
 * busy machine can make it, stops the proof stage for this check rather than proving with the next one under another identity.
 */
export async function resolveSolver(onCandidates?: (stampText: string) => void, onCompute?: () => void, knownDafny?: string | null): Promise<{ path: string; version: string }> {
  const candidates = solverCandidates(knownDafny);
  onCandidates?.(solverStamp(candidates));
  const [chosen] = candidates;
  if (!chosen) throw new SolverUnavailable(`the proof stage needs a Z3 solver: none is bundled with ${knownDafny ?? findDafny() ?? "Dafny"}, beside it or on the PATH; run \`${vibestackCommand("doctor --install-dafny")}\``);
  const real = fs.realpathSync(chosen);
  const { value, keep } = lasting(`z3 --version ${chosen}`, [chosen, real]);
  if (value) return { path: real, version: value };
  onCompute?.();
  const result = await exec(chosen, ["--version"], path.dirname(chosen)).catch((error: Error) => ({ status: -1, stdout: "", stderr: error.message, stopped: undefined }));
  const version = result.status === 0 && !result.stopped && result.stdout.match(/Z3 version (\d+\.\d+\.\d+)/)?.[1];
  if (!version) throw new SolverUnavailable(`${chosen} did not say its version (${(result.stopped ?? result.stderr.trim()) || result.stdout.trim() || `status ${result.status}`}); check again`);
  return { path: real, version: keep(version) };
}

export async function findVibelangBinary(): Promise<string | null> {
  try {
    const { findBinary } = await import("vibelang/binary");
    return findBinary();
  } catch {
    return null;
  }
}

export interface ToolchainFingerprintOptions {
  /** Include Dafny & Z3 (1,007-file walk). Defaults to true for full backward compatibility. */
  formal?: boolean;
  /** Project root used to infer active target languages and owner directories. */
  root?: string;
  /** Active target languages; defaults to inferred targets from `root`, or `["vibelang"]` when omitted. */
  targets?: readonly TargetLang[];
  resolveTarget?: (lang: TargetLang) => Promise<TargetBackend | undefined> | TargetBackend | undefined;
}

const TARGET_TOOL_BINS: Partial<Record<TargetLang, readonly string[]>> = {
  rust: RUST_BINS,
  python: PYTHON_BINS,
  solidity: ["forge", "anvil", "halmos"],
  solana: ["rustc", "cargo", "cargo-build-sbf", "anchor", "cargo-kani"],
  swift: ["swift", "swiftc"],
  kotlin: ["kotlinc", "gradle"],
};

const TARGET_EXTRA_MANIFESTS: Partial<Record<TargetLang, readonly string[]>> = {
  rust: ["rust-toolchain.toml", "rust-toolchain"],
  python: [".python-version"],
  solidity: ["remappings.txt", ".gitmodules"],
  solana: ["rust-toolchain.toml", "codama.json"],
};

async function inferActiveTargets(root: string | undefined, explicit?: readonly TargetLang[]) {
  const resolvedRoot = root ? path.resolve(root) : process.cwd();
  const byLang = new Map<TargetLang, Set<string>>();
  const add = (lang: TargetLang, dir: string) => {
    const dirs = byLang.get(lang) ?? new Set<string>();
    dirs.add(dir);
    byLang.set(lang, dirs);
  };
  if (root) {
    const config = loadConfig(resolvedRoot);
    const dirs = new Set(Object.values(config.spec.owners));
    if (fs.existsSync(path.join(resolvedRoot, config.spec.dir))) {
      const { codeDirs } = await import("./util.ts");
      for (const dir of codeDirs(resolvedRoot)) dirs.add(dir);
    }
    dirs.add("");
    for (const cfg of ownerConfigsFor(resolvedRoot, [...dirs]).values()) {
      for (const lang of cfg.targets) add(lang, path.join(resolvedRoot, cfg.dir));
    }
    const detected = detectOwnerLang(resolvedRoot);
    if (detected) add(detected, resolvedRoot);
  }
  const targets = [...new Set(explicit ?? (byLang.size ? byLang.keys() : ["vibelang" as TargetLang]))].sort();
  return { targets, resolvedRoot, dirsFor: (lang: TargetLang) => [...(byLang.get(lang) ?? [resolvedRoot])].sort() };
}

async function fingerprintTargetCached(
  lang: TargetLang,
  ownerDir: string,
  backend: TargetBackend,
  root: string,
): Promise<TargetFingerprint> {
  const stampEntries: [string, string][] = [];
  const watchedFiles: string[] = [];

  const extraDirs = lang === "python" ? [ownerDir, root].map((dir) => path.join(dir, ".venv", process.platform === "win32" ? "Scripts" : "bin")) : [];
  if (lang === "rust" || lang === "solana") extraDirs.push(path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"), "bin"));
  for (const binName of TARGET_TOOL_BINS[lang] ?? []) {
    for (const dir of extraDirs) {
      const local = path.join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
      stampEntries.push([local, fileStamp(local)]);
    }
    const found = onPath(binName);
    if (!found) {
      stampEntries.push([`bin:${binName}`, ""]);
      continue;
    }
    let real = "";
    try { real = fs.realpathSync(found); } catch { /* ignore */ }
    stampEntries.push([`bin:${binName}`, `${found}|${fileStamp(found, false)}|${real}|${real ? fileStamp(real) : ""}`]);
    if (real && watchedFiles.length < 8) watchedFiles.push(real);
  }

  if (lang === "rust" || lang === "solana") {
    for (const file of rustSettingsFiles(ownerDir, true)) stampEntries.push([file, fileStamp(file)]);
  }
  const manifestNames = new Set<string>([
    ...backend.manifestFiles,
    ...backend.lockFiles,
    ...(TARGET_EXTRA_MANIFESTS[lang] ?? []),
  ]);
  for (const name of [...manifestNames].sort()) {
    const file = path.join(ownerDir, name);
    const s = fileStamp(file);
    stampEntries.push([`manifest:${name}`, s]);
    if (s && watchedFiles.length < 8) watchedFiles.push(file);
  }

  const stampDigest = createHash("sha256")
    .update(JSON.stringify([lang, ownerDir, targetEnvironment(lang), stampEntries]))
    .digest("hex");
  const { value, keep } = lasting(`target-toolchain ${lang} ${ownerDir}`, watchedFiles, stampDigest);
  if (value !== undefined) {
    try {
      return JSON.parse(value) as TargetFingerprint;
    } catch { /* recompute */ }
  }
  const fp = await backend.fingerprint(ownerDir, root);
  keep(JSON.stringify(fp));
  return fp;
}

export function runtimeToolchainFrom<T extends { dafny: unknown; z3: unknown }>(full: T): T {
  return { ...full, dafny: null, z3: null };
}

export async function toolchainFingerprint(options?: ToolchainFingerprintOptions) {
  const includeFormal = options?.formal !== false;
  const { targets: activeTargets, resolvedRoot, dirsFor } = await inferActiveTargets(options?.root, options?.targets);
  const includeVibelang = activeTargets.includes("vibelang");
  const extraTargets = activeTargets
    .filter((lang) => lang !== "vibelang" && lang !== "ts" && lang !== "specs-only")
    .sort();

  const dafnyBin = includeFormal ? (findDafny() ?? null) : null;
  let installed: DafnyInstall | { at: string; files?: undefined } | undefined;
  let solverAt: string | undefined;
  let computedSolver = false;
  const [z3, compiler] = await Promise.all([
    includeFormal
      ? resolveSolver((at) => { solverAt = at; }, () => { computedSolver = true; }, dafnyBin).catch((error: unknown) => {
        if (error instanceof SolverUnavailable) return null;
        throw error;
      })
      : Promise.resolve(null),
    includeVibelang ? findVibelangBinary() : Promise.resolve(null),
  ]);
  fs.accessSync(process.execPath, fs.constants.X_OK);
  if (compiler) fs.accessSync(compiler, fs.constants.X_OK);
  if (z3) fs.accessSync(z3.path, fs.constants.X_OK);
  let computedDafny = false;
  const dafny = includeFormal && dafnyBin
    ? await readDafnyIdentity((installed = readDafnyInstallation()).files ? installed : undefined, () => { computedDafny = true; })
    : null;
  if (includeFormal && ((installed && (computedDafny || !installed.files) && (installed.files ? !installed.unchanged() : readDafnyInstallation().at !== installed.at))
    || (solverAt !== undefined && (computedSolver || computedDafny || !installed?.files) && solverStamp(solverCandidates()) !== solverAt))) {
    throw new InstallationChanged();
  }

  let targetToolchains: Record<string, TargetFingerprint> | undefined;
  if (extraTargets.length > 0) {
    const entries = await Promise.all(extraTargets.map(async (lang) => {
      const backend = await options?.resolveTarget?.(lang);
      if (!backend) throw new Error(`no toolchain for target "${lang}"`);
      return Promise.all(dirsFor(lang).map(async (dir, index) => {
        const key = index === 0 ? lang : `${lang}:${path.relative(resolvedRoot, dir).replaceAll(path.sep, "/")}`;
        return [key, await fingerprintTargetCached(lang, dir, backend, resolvedRoot)] as const;
      }));
    }));
    targetToolchains = Object.fromEntries(entries.flat());
  }

  return {
    platform: process.platform, arch: process.arch,
    node: { version: process.versions.node, digest: executableDigest(process.execPath) },
    dafny,
    z3: z3 && { version: z3.version, digest: executableDigest(z3.path) },
    vibelang: compiler ? { version: packageVersion("vibelang"), digest: executableDigest(compiler) } : null,
    packages: ["@informalsystems/quint", "lemmascript", "vibelang-runtime", "vibelang-vite", "typescript", "vitest", "effect", "@effect/platform-node", "@effect/vitest"].map(packageVersion),
    ...(targetToolchains ? { targetToolchains, targetEnvironments: extraTargets.map((lang) => targetEnvironment(lang)) } : {}),
  };
}
