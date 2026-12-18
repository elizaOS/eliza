import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBin, formatStamp, stamp, tryLock, writeWhole } from "./run.ts";

// eslint-disable-next-line no-control-regex
export function installedText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, "").trim()
}

export function installedValue(value: unknown): unknown {
  if (typeof value === "string") return installedText(value)
  if (Array.isArray(value)) return value.map((item) => installedValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[installedText(key)] = installedValue(item)
    return plain
  }
  return value
}

export function installedName(value: unknown): string {
  return typeof value === "string" ? installedText(value) : ""
}

export class InstallationChanged extends Error {
  constructor() { super("a tool installation changed during this check; run the check again"); }
}

/**
 * What was said of installed files, remembered across processes while each is unchanged: the same device, inode, size,
 * and modification and change times, which a copy or an archive cannot set back. An unchanged toolchain is not read again.
 */
export const LASTING = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibestack", "toolchain.json");
const MAX_TOOLCHAIN_ENTRIES = 512;
const PRUNE_EXISTENCE_THRESHOLD = 256;
const TOUCH_FLUSH_AGE_MS = 60 * 60 * 1000;
const programsPrefix = path.join(path.dirname(LASTING), "programs") + path.sep;
interface Known { files: string[]; stamp: string; value: string; at?: number }
type Said = Record<string, Known>;
const isKnown = (k: unknown): k is Known => typeof k === "object" && k !== null
  && "files" in k && Array.isArray(k.files) && k.files.every((f) => typeof f === "string")
  && "stamp" in k && typeof k.stamp === "string" && "value" in k && typeof k.value === "string"
  && (!("at" in k) || k.at === undefined || (typeof k.at === "number" && Number.isFinite(k.at)));
const isLegacyBlottedKey = (key: string) => key.startsWith("package contents ");
let said: Said | undefined;
const learned: Said = {};
const touched = new Set<string>();
let exitHooked = false;
let needsCompact = false;
const readSaid = (inspect = false): Said => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(LASTING, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    const valid = Object.entries(parsed).filter(([, k]) => isKnown(k));
    if (inspect && (valid.length > MAX_TOOLCHAIN_ENTRIES
      || valid.some(([key, k]) => isLegacyBlottedKey(key) || k.files.length > 8 || (k.files.length > 0 && k.files[0].startsWith(programsPrefix))))) {
      needsCompact = true;
    }
    return Object.fromEntries(valid);
  } catch {
    return {};
  }
};
const STALE_TMP_MS = 60 * 60 * 1000;
const pruneStaleLastingTemps = (now: number) => {
  const dir = path.dirname(LASTING);
  const prefix = `${path.basename(LASTING)}.`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || (!name.endsWith(".tmp") && !name.endsWith(".stale"))) continue;
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat && now - stat.mtimeMs > STALE_TMP_MS) fs.rmSync(full, { force: true });
    }
  } catch { /* optional cleanup */ }
};
const sleepBrief = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const acquireLastingLock = (): (() => void) | undefined => {
  const lockFile = `${LASTING}.lock`;
  for (const delay of [0, 5, 10, 20, 40, 60]) {
    if (delay > 0) sleepBrief(delay);
    const held = tryLock(lockFile);
    if (typeof held === "function") return held;
  }
  return undefined;
};
const keepSaid = () => {
  if (!Object.keys(learned).length && !needsCompact) return true;
  let release: (() => void) | undefined;
  try {
    fs.mkdirSync(path.dirname(LASTING), { recursive: true });
    release = acquireLastingLock();
    if (!release) return false;
    const now = Date.now();
    let merged = Object.entries({ ...readSaid(), ...learned })
      .filter(([key, k]) => !isLegacyBlottedKey(key) && (!k.files.length || !k.files[0].startsWith(programsPrefix)))
      .map(([key, k]): [string, Known] => [key, touched.has(key) ? { ...k, at: now } : k]);
    if (merged.length > PRUNE_EXISTENCE_THRESHOLD) {
      merged = merged.filter(([key, k]) => touched.has(key) || !k.files.length || fs.existsSync(k.files[0]));
    }
    const pinned = merged.filter(([key]) => touched.has(key));
    const others = merged.filter(([key]) => !touched.has(key)).sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0));
    const retained = [...pinned, ...others.slice(0, Math.max(0, MAX_TOOLCHAIN_ENTRIES - pinned.length))];
    writeWhole(LASTING, JSON.stringify(Object.fromEntries(retained)));
    pruneStaleLastingTemps(now);
    needsCompact = false;
    return true;
  } catch {
    return false;
  } finally {
    release?.();
  }
};
const hookExit = () => { if (!exitHooked) { exitHooked = true; process.once("exit", keepSaid); } };

export function isRestoredCiCache(): boolean {
  return process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
}

export function stampsMatchRestored(recorded: string, current: string): boolean {
  recorded = installedText(recorded);
  current = installedText(current);
  if (recorded === current) return true;
  if (!isRestoredCiCache()) return false;
  const recLines = recorded.split(/[\n ]/);
  const curLines = current.split(/[\n ]/);
  if (recLines.length !== curLines.length) return false;
  for (let i = 0; i < recLines.length; i++) {
    if (recLines[i] === curLines[i]) continue;
    const r = recLines[i].split(":");
    const c = curLines[i].split(":");
    if (r.length !== 6 || c.length !== 6) return false;
    if (r[0] === c[0] && r[1] === c[1]) return false;
    if (r[2] !== c[2] || r[5] !== c[5]) return false;
    if (r[3] !== c[3]) {
      try {
        const rm = BigInt(r[3]);
        const cm = BigInt(c[3]);
        const secMatch = (cm % 1_000_000_000n === 0n && cm === (rm / 1_000_000_000n) * 1_000_000_000n)
          || (rm % 1_000_000_000n === 0n && rm === (cm / 1_000_000_000n) * 1_000_000_000n);
        if (!secMatch) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

export function lasting(key: string, files: string[], now = stamp(files)) {
  if (!said) {
    said = readSaid(true);
    if (needsCompact) hookExit();
  }
  const known = said[key];
  const exact = known?.stamp === now;
  const restored = !exact && known !== undefined && stampsMatchRestored(known.stamp, now);
  const hit = exact || restored;
  if (hit) {
    const ts = Date.now();
    if (restored) {
      known.stamp = now;
      learned[key] = known;
      hookExit();
    } else if ((known.at ?? 0) < ts - TOUCH_FLUSH_AGE_MS) {
      needsCompact = true;
      hookExit();
    }
    known.at = ts;
    touched.add(key);
  }
  return {
    value: hit ? known.value : undefined,
    keep: (value: string) => {
      hookExit();
      touched.add(key);
      said![key] = learned[key] = { files, stamp: now, value, at: Date.now() };
      return value;
    },
  };
}

function lastingFile(prefix: string, read: (bytes: Buffer) => string | undefined) {
  const known = new Map<string, { at: string; value: string | undefined }>();
  return (file: string, knownStamp?: string): string | undefined => {
    const at = knownStamp ?? stamp([file]);
    const old = known.get(file);
    if (old?.at === at) return old.value;
    const { value, keep } = lasting(`${prefix} ${file}`, [file], at);
    const resolved = value ?? read(fs.readFileSync(file));
    if (value === undefined && resolved !== undefined) keep(resolved);
    known.set(file, { at, value: resolved });
    return resolved;
  };
}

const digestFile = lastingFile("sha256", (bytes) => createHash("sha256").update(bytes).digest("hex"));

/** The executable's bytes, independent of the directory its installation lives in. */
export const executableDigest = (file: string, knownStamp?: string): string => digestFile(file, knownStamp)!;

export function packageLocation(name: string, from: string, exists: (file: string) => boolean = fs.existsSync): string | undefined {
  name = installedText(name);
  for (let dir = installedText(from); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (path.basename(dir) !== "node_modules" && exists(path.join(candidate, "package.json"))) {
      exists(candidate);
      return fs.realpathSync(candidate);
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}

export function packageRoots(exe: string, name: string, exists: (file: string) => boolean = fs.existsSync) {
  const loaded = packageLocation(name, import.meta.dirname, exists);
  return [packageLocation(name, path.resolve(exe, "../../.."), exists) ?? loaded, loaded] as const;
}

const evaluatorVersion = lastingFile("quint-eval-ver", (bytes) => bytes.toString("utf8").match(/QUINT_EVALUATOR_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1]);

/** An evaluator a Quint that a project runs pins: the version its `binaryManager.js` names, and where it keeps that build. */
export interface PinnedEvaluator { readonly manager: string; readonly version: string; readonly file: string }

/** The evaluators each Quint that `root` runs looks for; undefined when one of them cannot say which. */
export function pinnedEvaluators(root: string): { exe: string; home: string; pinned: PinnedEvaluator[] } | undefined {
  const exe = findBin("quint", root);
  const home = process.env.QUINT_HOME ?? path.join(os.homedir(), ".quint");
  if (!exe || !path.isAbsolute(home)) return undefined;
  const binary = process.platform === "win32" ? "quint_evaluator.exe" : "quint_evaluator";
  const pinned: PinnedEvaluator[] = [];
  for (const location of new Set(packageRoots(exe, "@informalsystems/quint"))) {
    if (!location) return undefined;
    const manager = path.join(location, "dist/src/rust/binaryManager.js");
    let version: string | undefined;
    try { version = evaluatorVersion(manager); } catch { return undefined; }
    if (!version) return undefined;
    pinned.push({ manager, version, file: path.join(home, `rust-evaluator-${version}`, binary) });
  }
  return { exe, home, pinned };
}

interface ObservedManager {
  file: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mode: bigint;
  digest: string;
}

function readEvaluator(root: string, observed?: string[], managers?: ObservedManager[]): string | undefined {
  const found = pinnedEvaluators(root);
  if (!found) return undefined;
  const { exe, home } = found;
  const digests = new Set<string>();
  for (const { manager, file } of found.pinned) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      const stat = fs.statSync(file, { bigint: true });
      if (!stat.isFile()) return undefined;
      const at = formatStamp(stat);
      if (observed) {
        const directory = path.dirname(file);
        const homeStat = fs.lstatSync(home, { bigint: true });
        observed.push(exe, manager, file, fs.realpathSync(file), at,
          `${homeStat.dev}:${homeStat.ino}:${homeStat.isSymbolicLink() ? "l" : "d"}`, fs.realpathSync(home),
          formatStamp(fs.lstatSync(directory, { bigint: true })), stamp([directory]));
      }
      if (managers) {
        const mStat = fs.statSync(manager, { bigint: true });
        if (!mStat.isFile()) return undefined;
        managers.push({
          file: manager,
          dev: mStat.dev,
          ino: mStat.ino,
          size: mStat.size,
          mtimeNs: mStat.mtimeNs,
          ctimeNs: mStat.ctimeNs,
          mode: mStat.mode & 0o700n,
          digest: executableDigest(manager, formatStamp(mStat)),
        });
      }
      digests.add(executableDigest(file, at));
    } catch { return undefined; }
  }
  return [...digests].join(" ");
}

export interface CheckMemo {
  evaluators: Map<string, Evaluator>;
  packageManagers: Map<string, { name: string; lock?: string }>;
  gitIgnored: Map<string, Set<string>>;
  gitRepoIgnored: Map<string, Map<string, string[]>>;
  testInputs: Map<string, string | undefined>;
  pageInputs: Map<string, { fingerprint: string; runsTools: boolean } | undefined>;
  dafnyPath?: { key: string; value: string | undefined };
}

const checkMemoStore = new AsyncLocalStorage<CheckMemo>();

export function withCheckMemo<T>(run: () => T): T {
  const memo: CheckMemo = {
    evaluators: new Map(),
    packageManagers: new Map(),
    gitIgnored: new Map(),
    gitRepoIgnored: new Map(),
    testInputs: new Map(),
    pageInputs: new Map(),
  };
  return checkMemoStore.run(memo, run);
}

export const currentCheckMemo = (): CheckMemo | undefined => checkMemoStore.getStore();

export function invalidateCheckInputs(root?: string) {
  const memo = checkMemoStore.getStore();
  if (!memo) return;
  if (root === undefined) {
    memo.gitIgnored.clear();
    memo.gitRepoIgnored.clear();
    memo.testInputs.clear();
    memo.pageInputs.clear();
    memo.packageManagers.clear();
    return;
  }
  const resolved = path.resolve(root);
  const real = (() => { try { return fs.realpathSync(resolved); } catch { return resolved; } })();
  const isRelatedPath = (key: string) => key === resolved || key === real
    || key.startsWith(`${resolved}\0`) || key.startsWith(`${real}\0`)
    || key.startsWith(`${resolved}${path.sep}`) || key.startsWith(`${real}${path.sep}`)
    || resolved.startsWith(`${key}${path.sep}`) || real.startsWith(`${key}${path.sep}`);
  for (const key of memo.gitIgnored.keys()) if (isRelatedPath(key)) memo.gitIgnored.delete(key);
  for (const key of memo.gitRepoIgnored.keys()) if (isRelatedPath(key)) memo.gitRepoIgnored.delete(key);
  memo.testInputs.clear();
  memo.pageInputs.clear();
  for (const key of memo.packageManagers.keys()) if (isRelatedPath(key)) memo.packageManagers.delete(key);
}

export function checkEvaluator(root: string): Evaluator | undefined {
  const memo = checkMemoStore.getStore();
  const known = memo?.evaluators.get(root);
  if (known) return known;
  const evaluator = installedEvaluator(root);
  if (evaluator) memo?.evaluators.set(root, evaluator);
  return evaluator;
}

export const evaluatorIdentity = (root: string) => {
  const memo = checkMemoStore.getStore();
  if (memo) return checkEvaluator(root)?.id;
  return readEvaluator(root);
};

export interface Evaluator { id: string; unchanged: () => boolean }

export function installedEvaluator(root: string): Evaluator | undefined {
  const observed: string[] = [];
  const managers: ObservedManager[] = [];
  const id = readEvaluator(root, observed, managers);
  return id ? { id, unchanged: () => {
    const current: string[] = [];
    if (readEvaluator(root, current) !== id || current.length !== observed.length || !current.every((value, i) => value === observed[i])) return false;
    for (const m of managers) {
      let stat: fs.BigIntStats;
      try { stat = fs.statSync(m.file, { bigint: true }); } catch { return false; }
      if (!stat.isFile() || stat.dev !== m.dev || stat.ino !== m.ino || stat.size !== m.size || stat.mtimeNs !== m.mtimeNs || (stat.mode & 0o700n) !== m.mode) return false;
      if (stat.ctimeNs === m.ctimeNs) continue;
      if (stat.nlink < 2n) return false;
      try {
        if (createHash("sha256").update(fs.readFileSync(m.file)).digest("hex") !== m.digest) return false;
        const after = fs.statSync(m.file, { bigint: true });
        if (!after.isFile() || after.dev !== m.dev || after.ino !== m.ino || after.size !== m.size || after.mtimeNs !== m.mtimeNs || (after.mode & 0o700n) !== m.mode) return false;
        m.ctimeNs = after.ctimeNs;
      } catch { return false; }
    }
    return true;
  } } : undefined;
}

/**
 * The pinned Android build tools and platform JAR the OS tests run against, as selected by
 * packages/os/test/support/android-tools.ts. The SDK is the first existing candidate among
 * ANDROID_HOME, ANDROID_SDK_ROOT and the usual home directories; these are the files those tests
 * require of it, and without any of them they skip their Android journeys, or on CI fail them.
 */
const ANDROID_BUILD_TOOLS = "build-tools/36.0.0";
const ANDROID_JAR = "platforms/android-36/android.jar";
const ANDROID_EXECUTABLES = ["aapt", "aapt2", "apksigner", "zipalign"].map((tool) => `${ANDROID_BUILD_TOOLS}/${tool}`);
const ANDROID_REQUIRED = [...ANDROID_EXECUTABLES, ANDROID_JAR];

const runnable = (file: string): string | null => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
};

/**
 * The executable named `name` that the PATH finds first, as the stock apksigner launcher finds java, or null when none
 * does. A relative entry before it could choose a different program from a package's working directory, so it throws.
 */
function pathExecutable(name: string): string | null {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) throw new Error(`PATH entry "${dir}" depends on the working directory`);
    const found = extensions.map((extension) => runnable(path.join(dir, name + extension))).find((file) => file !== null);
    if (found) return found;
  }
  return null;
}

/** The Java executables the OS tests run: the configured JDK's, else the PATH's, and the PATH's java that apksigner runs. */
function javaExecutables(): Record<string, string | null> {
  const javaHome = process.env.JAVA_HOME;
  const configured = (name: string) => javaHome ? runnable(path.join(javaHome, "bin", name)) : pathExecutable(name);
  return {
    java: configured("java"),
    javac: configured("javac"),
    keytool: (javaHome ? runnable(path.join(javaHome, "bin", "keytool")) : null) ?? pathExecutable("keytool"),
    "apksigner-java": pathExecutable("java"),
  };
}

function jdkFor(executable: string): string | undefined {
  const bin = path.dirname(fs.realpathSync(executable));
  const home = path.dirname(bin);
  return path.basename(bin) === "bin" && fs.statSync(path.join(home, "release"), { throwIfNoEntry: false })?.isFile()
    ? home : undefined;
}

/** The files of one directory tree, in a stable order, with the label each is hashed under. */
function androidTreeFiles(root: string, label: string): { file: string; label: string }[] {
  const found: { file: string; label: string }[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, prefix: string) => {
    const real = fs.realpathSync(dir);
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const next = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stats = fs.statSync(file);
      if (stats.isDirectory()) walk(file, next);
      else if (stats.isFile()) found.push({ file, label: next });
    }
  };
  walk(root, label);
  return found.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

/**
 * The Android toolchain the OS tests actually run or skip by, as one digest. With the selected SDK complete, it covers
 * the bytes of its pinned build tools and platform JAR; otherwise it names what the tests found missing, so a run that
 * skipped its Android journeys is recorded under a toolchain no equipped run shares. Either way it covers the JDKs of
 * the configured java, javac and keytool and of the java the stock apksigner launcher resolves through PATH, and those
 * executables. It covers bytes, not directories, so installing the same toolchain at another path, or restoring a
 * replaced file's bytes, records the same toolchain again, while any changed file records a different one. Each file is
 * read again only when its stamp changes (`lasting`). Nothing is returned when a selected Java is not inside a JDK, or
 * the PATH it was found on depends on the working directory, since then what ran cannot be named.
 */
export function androidToolchainIdentity(): string | undefined {
  try {
    const sdk = [
      process.env.ANDROID_HOME,
      process.env.ANDROID_SDK_ROOT,
      path.join(os.homedir(), "Library", "Android", "sdk"),
      path.join(os.homedir(), "Android", "Sdk"),
    ].find((candidate) => candidate !== undefined && candidate !== "" && fs.existsSync(candidate));
    const missing = sdk === undefined ? ["sdk"] : ANDROID_REQUIRED.filter((file) => !fs.existsSync(path.join(sdk, file)));
    if (missing.length > 0 && process.env.CI === "true") return undefined;
    if (sdk !== undefined && missing.length === 0 && ANDROID_EXECUTABLES.some((file) => !runnable(path.join(sdk, file)))) return undefined;
    const executables = javaExecutables();
    const jdks = new Map<string, string>();
    for (const [name, executable] of Object.entries(executables)) {
      if (executable === null) continue;
      const home = jdkFor(executable);
      if (!home) return undefined;
      if (!jdks.has(home)) jdks.set(home, name);
    }
    const files = [
      ...sdk === undefined || missing.length ? [] : [
        ...androidTreeFiles(path.join(sdk, ANDROID_BUILD_TOOLS), "build-tools"),
        { file: path.join(sdk, ANDROID_JAR), label: "platform/android.jar" },
      ],
      ...[...jdks].flatMap(([home, name]) => androidTreeFiles(home, `jdk/${name}`)),
    ];
    const digests = missing.map((file) => `missing ${file}`);
    const seen = new Set<string>();
    for (const { file, label } of files) {
      const real = fs.realpathSync(file);
      if (seen.has(real)) continue;
      seen.add(real);
      digests.push(`${label} ${executableDigest(file)}`);
    }
    for (const [name, executable] of Object.entries(executables))
      digests.push(`${name} ${executable === null ? "none" : executableDigest(executable)}`);
    return createHash("sha256").update(JSON.stringify(["android-toolchain-v3", ...digests])).digest("hex");
  } catch {
    return undefined;
  }
}
