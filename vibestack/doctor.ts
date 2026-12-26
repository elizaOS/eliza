import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkChromiumReady, chromiumVerificationFiles, installChromium, resolveChromiumPath } from "./chromium.ts";
import { detectOwnerLang, loadConfig, parsePnpmWorkspacePackages, workspaceMemberDirs, type ResolvedVibestackConfig, type TargetLang, type VerifyStageMode } from "./config.ts";
import { evaluatorIdentity, type PinnedEvaluator, pinnedEvaluators } from "./installed.ts";
import { auditCargoTomlLints } from "./lint-polyglot.ts";
import { cachedDafnyDir, exec, findBin, findDafny, onPath } from "./run.ts";
import { agentsImportFor, claudeMdImportsOldBlock, claudeMdReads, GENERATED_AGENT_DIRECTORIES, holdsMarkedBlock, toolGuardStatus, vibestackCommand, worktreeHookStatus } from "./skill-links.ts";
import { readDafnyVersionFast, resolveSolver } from "./toolchain.ts";
import { fileDigest } from "./util.ts";
import {
  classifyVersionDrift,
  defaultVersionCachePath,
  detectProjectVibestack,
  formatVersionDiagnostic,
  parseSemver,
  refreshVersionCache,
  shouldSkipVersionCheck,
} from "./version-check.ts";
import { formatBytes, staleWorktrees } from "./worktrees.ts";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

/** What `doctor` installs when it is missing: nothing, Dafny and its Z3 (`--install-dafny`), or every tool `pnpm check` runs (`--install`). */
export type DoctorInstall = "none" | "dafny" | "all";

export interface DoctorOptions {
  install?: DoctorInstall;
}

export interface TargetToolchainCheckOptions {
  findBinary?: (name: string, extraDirs: readonly string[]) => string | undefined;
  readVersion?: (bin: string, args: readonly string[], cwd: string) => Promise<string | undefined>;
  runInstall?: (cmd: string, args: readonly string[], cwd: string) => Promise<{ ok: boolean; output: string }>;
  install?: boolean;
  ci?: boolean;
  includeOptionalNextest?: boolean;
}

const cmdHint = (hasNode: boolean, args: string): string => (hasNode ? vibestackCommand(args) : `vibestack ${args}`);

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
  next?: string;
}

const DAFNY_VERSION = "4.11.0";
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MIN_NODE = 26;

interface DafnyAsset {
  readonly asset: string;
  readonly sha256: string;
}

function dafnyReleaseAsset(): DafnyAsset {
  const key = `${process.platform}:${process.arch}`;
  const assets: Record<string, DafnyAsset> = {
    "darwin:arm64": {
      asset: `dafny-${DAFNY_VERSION}-arm64-macos-13.zip`,
      sha256: "c90c75e7d5db9c6ccbb7127840dfe43f0ac938b039a7ebed146d8ead383a572f",
    },
    "darwin:x64": {
      asset: `dafny-${DAFNY_VERSION}-x64-macos-13.zip`,
      sha256: "5fc0de946c5b2fad33f16bd22a5b06f4fd0dfa7f6d770284237e3f1f3ca9f73d",
    },
    "linux:x64": {
      asset: `dafny-${DAFNY_VERSION}-x64-ubuntu-22.04.zip`,
      sha256: "a46a9ff7cdd720f7955854c78e95df13f4cfe6b80691b05f8654fe19e8267179",
    },
    "win32:x64": {
      asset: `dafny-${DAFNY_VERSION}-x64-windows-2022.zip`,
      sha256: "3653f05a111ca21e234709ea7b25ce96083fd6c6f10484256ba54110dbc0654d",
    },
  };
  const entry = assets[key];
  if (!entry) throw new Error(`no official Dafny ${DAFNY_VERSION} release asset for ${key}: run on an x64 machine or container (\`docker run --platform linux/amd64\`), or put Dafny ${DAFNY_VERSION} and its Z3 on PATH`);
  return entry;
}

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function makeExecutable(dir: string, binName: string): void {
  if (process.platform === "win32") return;
  fs.chmodSync(path.join(dir, binName), 0o755);
  const z3Dir = path.join(dir, "z3", "bin");
  if (!fs.existsSync(z3Dir)) return;
  for (const entry of fs.readdirSync(z3Dir)) {
    const file = path.join(z3Dir, entry);
    if (fs.statSync(file).isFile()) fs.chmodSync(file, 0o755);
  }
}

export async function installDafny(): Promise<string> {
  const { asset, sha256: expectedHash } = dafnyReleaseAsset();
  const url = `https://github.com/dafny-lang/dafny/releases/download/v${DAFNY_VERSION}/${asset}`;
  const targetDir = cachedDafnyDir();
  const binName = process.platform === "win32" ? "dafny.exe" : "dafny";
  const targetBin = path.join(targetDir, binName);
  console.log(`downloading Dafny ${DAFNY_VERSION}, which the proof stage runs, from ${url} into ${targetDir}`);
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".dafny-install-"));
  const archive = path.join(staging, asset);
  const extracted = path.join(staging, "out");
  let backupDir: string | undefined;
  try {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`failed to download ${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actualHash = createHash("sha256").update(bytes).digest("hex");
    if (actualHash !== expectedHash) {
      throw new Error(`checksum mismatch for ${asset}: expected ${expectedHash}, got ${actualHash}`);
    }
    fs.writeFileSync(archive, bytes);
    fs.mkdirSync(extracted, { recursive: true });
    const unzip = process.platform === "win32"
      ? await exec("powershell", ["-NoProfile", "-Command", `Expand-Archive -Path ${psSingleQuote(archive)} -DestinationPath ${psSingleQuote(extracted)} -Force`], staging)
      : await exec("unzip", ["-q", archive, "-d", extracted], staging);
    if (unzip.status !== 0 || unzip.stopped) {
      throw new Error(`failed to extract ${asset}: ${unzip.stderr || unzip.stdout || unzip.stopped}`);
    }
    fs.rmSync(archive, { force: true });
    const inner = path.join(extracted, "dafny");
    const sourceDir = fs.existsSync(path.join(inner, binName)) ? inner : extracted;
    const stagedBin = path.join(sourceDir, binName);
    if (!fs.existsSync(stagedBin)) {
      throw new Error(`extracted ${asset} did not contain ${binName}`);
    }
    makeExecutable(sourceDir, binName);
    const verify = await exec(stagedBin, ["--version"], sourceDir);
    if (verify.status !== 0) throw new Error(`extracted Dafny failed to run: ${verify.stderr || verify.stdout}`);

    if (fs.existsSync(targetDir)) {
      backupDir = `${targetDir}.bak-${process.pid}-${Date.now()}`;
      fs.renameSync(targetDir, backupDir);
    }
    try {
      fs.renameSync(sourceDir, targetDir);
    } catch (error) {
      if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        fs.renameSync(backupDir, targetDir);
        backupDir = undefined;
      }
      throw error;
    }
    return targetBin;
  } finally {
    if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const QUINT_RELEASES = "https://github.com/quint-co/quint/releases/download";

const QUINT_EVALUATOR_ASSETS: Readonly<Record<string, string>> = {
  "darwin:arm64": "quint_evaluator-aarch64-apple-darwin.tar.gz",
  "darwin:x64": "quint_evaluator-x86_64-apple-darwin.tar.gz",
  "linux:arm64": "quint_evaluator-aarch64-unknown-linux-gnu.tar.gz",
  "linux:x64": "quint_evaluator-x86_64-unknown-linux-gnu.tar.gz",
  "win32:x64": "quint_evaluator-x86_64-pc-windows-msvc.zip",
};

/**
 * Downloads the evaluator a Quint pins from its release, where Quint's own first-run downloader asks GitHub's API,
 * which limits the addresses cloud containers, boxes and CI runners share.
 */
export async function installQuintEvaluator(
  { version, file, sha256: expectedSha256 }: Pick<PinnedEvaluator, "version" | "file"> & { sha256?: string },
  download: typeof fetch = fetch,
): Promise<void> {
  const asset = QUINT_EVALUATOR_ASSETS[`${process.platform}:${process.arch}`];
  if (!asset) throw new Error(`Quint publishes no evaluator for ${process.platform} ${process.arch}`);
  const url = `${QUINT_RELEASES}/evaluator/${version}/${asset}`;
  const target = path.dirname(path.resolve(file));
  console.log(`downloading Quint's evaluator ${version}, which simulation runs, from ${url} into ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(target), ".evaluator-install-"));
  let backupDir: string | undefined;
  try {
    const response = await download(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`failed to download ${url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (expectedSha256) {
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (actualHash !== expectedSha256.toLowerCase()) {
        throw new Error(`checksum mismatch for ${asset}: expected ${expectedSha256}, got ${actualHash}`);
      }
    }
    const archive = path.join(staging, asset);
    const extracted = path.join(staging, "out");
    fs.writeFileSync(archive, bytes);
    if (!asset.endsWith(".zip")) {
      const listing = await exec("tar", ["-tzf", archive], staging);
      if (listing.status !== 0 || listing.stopped) {
        throw new Error(`failed to inspect ${asset}: ${listing.stderr || listing.stdout || listing.stopped}`);
      }
      for (const entry of listing.stdout.split(/\r?\n/).filter(Boolean)) {
        const normalized = entry.replaceAll("\\", "/");
        if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
          throw new Error(`refusing to extract unsafe archive entry ${entry} from ${asset}`);
        }
      }
    }
    fs.mkdirSync(extracted);
    const unpack = asset.endsWith(".zip")
      ? await exec("powershell", ["-NoProfile", "-Command", `Expand-Archive -Path ${psSingleQuote(archive)} -DestinationPath ${psSingleQuote(extracted)} -Force`], staging)
      : await exec("tar", ["-xzf", archive, "-C", extracted], staging);
    if (unpack.status !== 0 || unpack.stopped) throw new Error(`failed to extract ${asset}: ${unpack.stderr || unpack.stdout || unpack.stopped}`);
    const binary = path.join(extracted, path.basename(file));
    const binStat = fs.lstatSync(binary, { throwIfNoEntry: false });
    if (!binStat?.isFile()) throw new Error(`${asset} did not contain regular file ${path.basename(file)}`);
    if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
    if (fs.existsSync(target)) {
      backupDir = `${target}.bak-${process.pid}-${Date.now()}`;
      fs.renameSync(target, backupDir);
    }
    try {
      fs.renameSync(extracted, target);
    } catch (error) {
      if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(target)) {
        fs.renameSync(backupDir, target);
        backupDir = undefined;
      }
      throw error;
    }
  } finally {
    if (backupDir) fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const OTHER_LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const readOptional = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } };

/**
 * What says the project has a package manager other than pnpm: another's lock file at the root or in a workspace package,
 * a `packageManager` or `devEngines.packageManager` that names another or pnpm without its version, or workspaces listed
 * in package.json, which pnpm does not read.
 */
export function otherPackageManager(root: string): string | undefined {
  const workspace = readOptional(path.join(root, "pnpm-workspace.yaml"));
  const packages = workspace === undefined ? undefined : parsePnpmWorkspacePackages(workspace);
  const problems = [".", ...(packages ? workspaceMemberDirs(root) : [])].flatMap((dir) => OTHER_LOCKS.filter((lock) => fs.existsSync(path.join(root, dir, lock)))
    .map((lock) => `${path.posix.join(dir, lock)} is another package manager's lock file: the stack uses pnpm alone; delete it and run pnpm install`));
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")); } catch { manifest = undefined; }
  if (isRecord(manifest)) {
    const manager = manifest.packageManager;
    const [, name, version] = typeof manager === "string" ? /^([^@]*)(?:@(.*))?$/.exec(manager) ?? [] : [];
    if (typeof manager === "string" && name !== "pnpm") problems.push(`package.json names ${manager} as its packageManager: the stack uses pnpm alone`);
    else if (typeof manager === "string" && !version) problems.push("package.json names pnpm without a version as its packageManager, which pnpm refuses to run: write pnpm@<version>, as pnpm@10.24.0");
    const engines = isRecord(manifest.devEngines) ? manifest.devEngines.packageManager : undefined;
    const named = (Array.isArray(engines) ? engines : [engines]).flatMap((entry) => isRecord(entry) && typeof entry.name === "string" ? [entry.name] : []);
    if (named.length && !named.includes("pnpm")) problems.push(`package.json devEngines names ${named.join(", ")} as its packageManager: the stack uses pnpm alone; name pnpm there`);
    const listed = Array.isArray(manifest.workspaces) ? manifest.workspaces : isRecord(manifest.workspaces) && Array.isArray(manifest.workspaces.packages) ? manifest.workspaces.packages : [];
    if (listed.length && packages === undefined) problems.push("package.json lists workspaces, which pnpm does not read: move them to pnpm-workspace.yaml packages:");
  }
  return problems.length ? problems.join("; ") : undefined;
}

/** Dependencies that replace a part of the stack, and what does that job in it. */
const REPLACED = [
  { name: /^(?:nx|lerna|lage|wireit|@microsoft\/rush|@nx\/.+|@nrwl\/.+)$/, by: "Turborepo runs the tasks" },
  { name: /^(?:jest|mocha|ava|jasmine|karma|tap|uvu|@jest\/.+)$/, by: "Vitest runs the tests" },
  { name: /^(?:@pulumi\/.+|cdktf|@cdktf\/.+|serverless|sst|aws-cdk|aws-cdk-lib|vercel|netlify-cli)$/, by: "Alchemy deploys" },
  { name: /^@cloudflare\/vite-plugin$/, by: "Alchemy runs Workers locally" },
];
/** Where a script runs a command: at its start, after `&&`, `;`, `|`, `(` or `--`, or through a runner, past any `NAME=value` it sets. */
const COMMAND_AT = String.raw`(?:^|[;&|(]|\s--|\b(?:npx|pnpx|bunx|dlx|exec|yarn|pnpm)(?=\s))\s*(?:[A-Za-z_]\w*=\S*\s+)*`;
/** A script that deploys with another tool than Alchemy; Terraform, OpenTofu and Vercel count only as a command, not as a word or a `.vercel` path in another one. */
const OTHER_DEPLOY = new RegExp(String.raw`\bwrangler\s+(?:(?:pages|versions)\s+)?(?:deploy|publish)\b|${COMMAND_AT}(?:terraform|tofu)\s|\bpulumi(?:\s+-\S+(?:\s+[^-\s]\S*)?)*?\s+(?:up|destroy)\b|\b(?:sst|cdk|cdktf|netlify|serverless|sls)\s+deploy\b|${COMMAND_AT}vercel(?:@\S+)?(?:\s+deploy\b|(?:\s+-\S+)*\s+--prod\b|\s*(?:$|&&|;|\|))`);
/** The lowest major version of the stack's parts that a project may depend on. */
const MAJORS: Record<string, number> = { tailwindcss: 4, alchemy: 2 };

/** One `key: value` line of a block in pnpm-workspace.yaml, the key and the value unquoted. */
const YAML_ENTRY = /^\s*["']?([^"'\s:]+(?:\/[^"'\s:]+)?)["']?\s*:\s*(?:"([^"]*)"|'([^']*)'|([^"'\s]*))\s*$/;

/** The versions pnpm-workspace.yaml's catalogs give each dependency: "" for the default (`catalog:` or `catalogs.default`), a name for each other of `catalogs:`. */
export function workspaceLineWritten(value: string): boolean {
  return value.replace(/[\u200b-\u200d\ufeff]/g, "").trim().length > 0;
}

function catalogs(workspace: string): Map<string, Map<string, string>> {
  const found = new Map<string, Map<string, string>>();
  let block: "catalog" | "catalogs" | undefined, current: Map<string, string> | undefined, depth = 0;
  for (const raw of workspace.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!workspaceLineWritten(line) || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const entry = YAML_ENTRY.exec(line);
    const value = entry && (entry[2] ?? entry[3] ?? entry[4]);
    if (indent === 0) {
      block = line.startsWith("catalog:") ? "catalog" : line.startsWith("catalogs:") ? "catalogs" : undefined;
      current = block === "catalog" ? found.set("", found.get("") ?? new Map()).get("") : undefined;
      continue;
    }
    if (block === "catalogs" && entry && !value) { depth = indent; const name = entry[1] === "default" ? "" : entry[1]!; current = found.get(name) ?? new Map(); found.set(name, current); continue; }
    if (current && entry && value && (block === "catalog" || indent > depth)) current.set(entry[1]!, value);
  }
  return found;
}

/** The entries of pnpm-workspace.yaml's top-level `overrides:` block. */
function workspaceOverrides(workspace: string): [string, string][] {
  const found: [string, string][] = [];
  let inside = false;
  for (const raw of workspace.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!workspaceLineWritten(line) || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) { inside = /^overrides:\s*$/.test(line); continue; }
    const entry = inside ? YAML_ENTRY.exec(line) : undefined;
    const value = entry && (entry[2] ?? entry[3] ?? entry[4]);
    if (entry && value) found.push([entry[1]!, value]);
  }
  return found;
}

/** The highest major version a dependency range allows; undefined when it is not a plain semver range or has no upper bound. */
export function highestMajor(range: string): number | undefined {
  const spec = range.replace(/^npm:(?:@[^/]+\/)?[^@]+@/, "");
  if (/[:/]/.test(spec) || /^\s*(?:\*|x|latest|next)?\s*$/i.test(spec)) return undefined;
  const majors = spec.split("||").map((branch) => {
    const bounds = branch.trim();
    const hyphen = /^v?\d[^\s]*\s+-\s+v?(\d+)/.exec(bounds);
    if (hyphen) return Number(hyphen[1]);
    if (/(?:^|\s)>=?\s*v?\d/.test(bounds) && !/</.test(bounds)) return Infinity;
    const upper = /<(=?)\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(bounds);
    if (upper) return Number(upper[2]) - (upper[1] === "" && !Number(upper[3] ?? 0) && !Number(upper[4] ?? 0) ? 1 : 0);
    const major = /^[\^~=v\s<]*(\d+)/.exec(bounds.replace(/^>=?\s*v?\d[^\s]*\s*/, ""))?.[1];
    return major === undefined ? Infinity : Number(major);
  });
  const highest = Math.max(...majors);
  return Number.isFinite(highest) ? highest : undefined;
}

type Manifest = Partial<Record<"dependencies" | "devDependencies" | "optionalDependencies" | "peerDependencies" | "resolutions" | "scripts", Record<string, string>>> & {
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  pnpm?: { overrides?: Record<string, string> };
};

/**
 * What in the project's package.json files replaces a part of the stack, or depends on an older major version of one:
 * a dependency, an optional one or one under an `npm:` alias; a peer, which the project must bring at that version; and
 * an override at the root that forces every copy of the package to a version, in package.json or pnpm-workspace.yaml.
 */
export function stackProblems(root: string): string[] {
  const workspace = readOptional(path.join(root, "pnpm-workspace.yaml")) ?? "";
  const catalog = catalogs(workspace);
  const versionOf = (name: string, range: string) => {
    const named = /^catalog:(.*)$/.exec(range)?.[1];
    return named === undefined ? range : catalog.get(named === "default" ? "" : named)?.get(name);
  };
  const tooOld = (real: string, version: string | undefined) => {
    const major = version === undefined ? undefined : highestMajor(version);
    return real in MAJORS && major !== undefined && major < MAJORS[real]!;
  };
  const realName = (name: string, range: string) => /^npm:((?:@[^/]+\/)?[^@]+)@/.exec(range)?.[1] ?? name;
  const shown = (name: string, real: string) => real === name ? name : `${name} (${real})`;
  const overrideName = (key: string) => /^(?:\*\*\/)*((?:@[^/@>]+\/)?[^@>/]+)$/.exec(key)?.[1];
  const forced = (where: string, entries: [string, string][]) => entries.flatMap(([key, value]) => {
    const name = overrideName(key);
    const version = name === undefined ? undefined : versionOf(name, value);
    const real = name === undefined || version === undefined ? undefined : realName(name, version);
    return real !== undefined && tooOld(real, version) ? [`${where} ${key} ${version}: the stack uses version ${MAJORS[real]}`] : [];
  });
  const manifests = ["package.json", ...workspaceMemberDirs(root).map((dir) => path.join(dir, "package.json"))];
  return [...new Set(manifests.filter((file) => fs.existsSync(path.join(root, file))).flatMap((file) => {
    let manifest: Manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(root, file), "utf8")) as Manifest; } catch { return []; }
    const dependencies = [...Object.entries(manifest.dependencies ?? {}), ...Object.entries(manifest.devDependencies ?? {}), ...Object.entries(manifest.optionalDependencies ?? {})]
      .map(([name, range]) => { const version = versionOf(name, range); return [name, realName(name, version ?? range), version] as const; });
    const peers = Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !manifest.peerDependenciesMeta?.[name]?.optional);
    return [
      ...[...new Map(dependencies.map(([name, real]) => [name, real])).entries()].flatMap(([name, real]) => REPLACED.filter((part) => part.name.test(real)).map(({ by }) => `${file} depends on ${shown(name, real)}: ${by}`)),
      ...dependencies.flatMap(([name, real, version]) => tooOld(real, version) ? [`${file} depends on ${shown(name, real)} ${version}: the stack uses version ${MAJORS[real]}`] : []),
      ...peers.flatMap(([name, range]) => {
        const version = versionOf(name, range);
        const real = version === undefined ? name : realName(name, version);
        return tooOld(real, version) ? [`${file} asks for ${shown(name, real)} ${version} as a peer: the stack uses version ${MAJORS[real]}`] : [];
      }),
      ...(file === "package.json" ? [...forced("package.json pnpm.overrides", Object.entries(manifest.pnpm?.overrides ?? {})), ...forced("package.json resolutions", Object.entries(manifest.resolutions ?? {}))] : []),
      ...Object.entries(manifest.scripts ?? {}).filter(([, script]) => OTHER_DEPLOY.test(script)).map(([name]) => `${file} script ${name} deploys without Alchemy`),
    ];
  }).concat(forced("pnpm-workspace.yaml overrides", workspaceOverrides(workspace))))];
}

/** Whether the project builds on the whole stack: `vibelang` mode, where a `typescript` or `specs-only` project brings its own runner and tools. */
function omakase(root: string): boolean {
  try { return loadConfig(root).mode === "vibelang"; } catch { return true; }
}

export function checkStack(root: string): DoctorCheck {
  const problems = stackProblems(root);
  if (!problems.length) return { name: "stack", status: "ok", detail: "no dependency replaces a part of the stack" };
  return { name: "stack", status: omakase(root) ? "fail" : "warn", detail: problems.join("; ") };
}

export async function checkPnpm(root: string, required = true): Promise<DoctorCheck> {
  const other = otherPackageManager(root);
  if (other) return { name: "pnpm", status: omakase(root) ? "fail" : "warn", detail: other };
  const pnpm = onPath("pnpm");
  if (!pnpm) {
    return {
      name: "pnpm",
      status: required ? "fail" : "warn",
      detail: required ? "pnpm not found on PATH" : "pnpm not found on PATH (optional for non-Node projects)",
    };
  }
  const res = await exec(pnpm, ["--version"], root).catch(() => undefined);
  if (!res || res.status !== 0) {
    return { name: "pnpm", status: required ? "fail" : "warn", detail: `pnpm at ${pnpm} failed to run` };
  }
  return { name: "pnpm", status: "ok", detail: `${res.stdout.trim()} (${pnpm})` };
}

async function checkDafny(install: boolean, hasNode: boolean): Promise<DoctorCheck> {
  let dafny = findDafny();
  if (!dafny && install) {
    try {
      dafny = await installDafny();
    } catch (error) {
      return { name: "dafny", status: "fail", detail: `install failed: ${(error as Error).message}` };
    }
  }
  if (!dafny) {
    return {
      name: "dafny",
      status: "fail",
      detail: `Dafny 4.11 not found on PATH or in ${cachedDafnyDir()} (run \`${cmdHint(hasNode, "doctor --install-dafny")}\`)`,
    };
  }
  const checked = await readDafnyVersionFast();
  if (checked.problem) {
    const cachedDir = cachedDafnyDir();
    const cachedReal = fs.existsSync(cachedDir) ? fs.realpathSync(cachedDir) : cachedDir;
    const dafnyReal = fs.existsSync(dafny) ? fs.realpathSync(dafny) : dafny;
    if (install && !dafnyReal.startsWith(cachedReal + path.sep)) {
      try {
        const installed = await installDafny();
        const active = findDafny();
        if (active && active !== installed) {
          return {
            name: "dafny",
            status: "warn",
            detail: `installed Dafny ${DAFNY_VERSION} at ${installed}, but ${active} on PATH takes precedence; prepend ${cachedDir} to PATH or remove the older binary`,
          };
        }
        return { name: "dafny", status: "ok", detail: `installed Dafny ${DAFNY_VERSION} at ${installed}` };
      } catch (error) {
        return { name: "dafny", status: "fail", detail: `install failed: ${(error as Error).message}` };
      }
    }
    return { name: "dafny", status: "fail", detail: checked.problem };
  }
  return { name: "dafny", status: "ok", detail: `${checked.version} (${dafny})` };
}

/** The Z3 a proof runs (toolchain.ts, `solverCandidates`), and how to get the one bundled with the managed Dafny when it is another. */
async function checkSolver(hasNode: boolean): Promise<DoctorCheck> {
  const managed = (fs.existsSync(cachedDafnyDir()) ? fs.realpathSync(cachedDafnyDir()) : cachedDafnyDir()) + path.sep;
  return resolveSolver().then(
    ({ path: chosen, version }) => ({ name: "z3", status: "ok", detail: `${version} (${chosen})${chosen.startsWith(managed) ? "" : `; \`${cmdHint(hasNode, "doctor --install-dafny")}\` installs the Z3 bundled with Dafny ${DAFNY_VERSION}, which CI proves with`}` }),
    (error: Error) => ({ name: "z3", status: "fail", detail: error.message }));
}

async function checkQuint(root: string, install: boolean, hasNode: boolean): Promise<DoctorCheck> {
  const quint = findBin("quint", root);
  if (!quint) {
    return {
      name: "quint",
      status: "fail",
      detail: hasNode ? "quint CLI not found; run pnpm install" : "quint CLI not found; install @informalsystems/quint globally or add it to PATH",
    };
  }
  if (install && !evaluatorIdentity(root)) {
    try {
      for (const pinned of pinnedEvaluators(root)?.pinned ?? []) {
        if (!fs.existsSync(pinned.file)) await installQuintEvaluator(pinned);
      }
    } catch (error) {
      return { name: "quint", status: "fail", detail: `evaluator install failed: ${(error as Error).message}` };
    }
  }
  if (!evaluatorIdentity(root)) {
    return { name: "quint", status: "warn", detail: `CLI found (${quint}), Rust evaluator missing: run \`${cmdHint(hasNode, "doctor --install")}\`, or the first check downloads it through GitHub's rate-limited API` };
  }
  return { name: "quint", status: "ok", detail: `CLI and Rust evaluator ready (${quint})` };
}

async function checkChromium(root: string, install: boolean, hasNode: boolean): Promise<DoctorCheck> {
  let exe = await resolveChromiumPath(root);
  if (exe === undefined) {
    return { name: "chromium", status: "warn", detail: "Playwright not installed (optional unless running browser tests/explore)" };
  }
  if (install) {
    try {
      if (!exe || !fs.existsSync(exe) || !(await checkChromiumReady("both", root))) {
        await installChromium("both", root);
        exe = await resolveChromiumPath(root);
      }
    } catch (error) {
      return { name: "chromium", status: "fail", detail: `install failed: ${(error as Error).message}` };
    }
  }
  if (exe && fs.existsSync(exe)) {
    const bothFiles = chromiumVerificationFiles("both", exe, root);
    if (!bothFiles) {
      return { name: "chromium", status: "warn", detail: `Chromium found (${exe}), headless shell missing (run \`${cmdHint(hasNode, "doctor --install")}\`)` };
    }
    return { name: "chromium", status: "ok", detail: exe };
  }
  return { name: "chromium", status: "warn", detail: `Chromium not installed (optional unless running browser tests/explore; run \`${cmdHint(hasNode, "doctor --install")}\`)` };
}

export function checkSkillLinks(root: string, hasNode: boolean): DoctorCheck {
  const canonical = path.join(root, ".agents/skills");
  if (!fs.existsSync(canonical)) {
    return { name: "skills", status: "warn", detail: `.agents/skills not present (run \`${cmdHint(hasNode, "init")}\`)` };
  }
  const missing: string[] = [];
  const elsewhere: string[] = [];
  for (const agent of GENERATED_AGENT_DIRECTORIES) {
    const dest = path.join(root, agent, "skills");
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    const parent = fs.lstatSync(path.join(root, agent), { throwIfNoEntry: false });
    if (!parent || parent.isDirectory()) { missing.push(`${agent}/skills`); continue; }
    const target = parent.isSymbolicLink() ? (() => { try { return fs.realpathSync(path.join(root, agent)); } catch { return undefined; } })() : undefined;
    elsewhere.push(target === undefined
      ? `${agent} is not a directory, so \`${cmdHint(hasNode, "link")}\` leaves it alone: replace it with a directory and run \`${cmdHint(hasNode, "link")}\``
      : `${agent} is a link to ${target}, which \`${cmdHint(hasNode, "link")}\` leaves alone: if only this project uses it, link ${path.join(target, "skills")} to ${canonical}, or replace the link with a directory and run \`${cmdHint(hasNode, "link")}\``);
  }
  const claude = fs.existsSync(path.join(root, "AGENTS.md")) ? claudeMdReads(root) : "reads";
  if (claude === "absent") missing.push("CLAUDE.md");
  if (missing.length || elsewhere.length) {
    return { name: "skills", status: "warn", detail: [...missing.length ? [`missing links: ${missing.join(", ")} (run \`${cmdHint(hasNode, "link")}\`)`] : [], ...elsewhere].join("; ") };
  }
  if (claude === "own" && holdsMarkedBlock(readOptional(path.join(root, "CLAUDE.md")))) {
    return { name: "skills", status: "warn", detail: `CLAUDE.md is an older copy of AGENTS.md, so Claude Code reads outdated instructions: copy AGENTS.md over it again to keep a copy, or run \`${cmdHint(hasNode, "init")}\`, which takes its Vibestack block out and adds the line @AGENTS.md to it` };
  }
  if (claudeMdImportsOldBlock(root)) {
    return { name: "skills", status: "warn", detail: `CLAUDE.md imports AGENTS.md but still holds an older copy of Vibestack's block, so Claude Code reads outdated instructions beside the current ones: run \`${cmdHint(hasNode, "init")}\`, which takes the block out` };
  }
  if (claude === "own") {
    return { name: "skills", status: "warn", detail: `CLAUDE.md neither links to nor imports AGENTS.md, so Claude Code never reads it: run \`${cmdHint(hasNode, "init")}\`, which adds the line @AGENTS.md to it` };
  }
  if (claude === "elsewhere") {
    return { name: "skills", status: "warn", detail: `CLAUDE.md links to another file than AGENTS.md, so Claude Code never reads AGENTS.md: point the link at AGENTS.md, or add the line ${agentsImportFor(root)} to the file it names` };
  }
  return { name: "skills", status: "ok", detail: `all ${GENERATED_AGENT_DIRECTORIES.length} agent skill links present` };
}

function checkManifest(root: string, hasNode: boolean): DoctorCheck {
  const manifestFile = path.join(root, ".agents/.vibestack-manifest.json");
  if (!fs.existsSync(manifestFile)) {
    return { name: "manifest", status: "warn", detail: `.agents/.vibestack-manifest.json not present (run \`${cmdHint(hasNode, "init")}\` to track managed assets)` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { version?: string; files?: Record<string, string> };
    if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
      return { name: "manifest", status: "fail", detail: ".agents/.vibestack-manifest.json is malformed" };
    }
    const modified: string[] = [];
    const missing: string[] = [];
    const resolvedRoot = path.resolve(root);
    for (const [rel, expectedHash] of Object.entries(parsed.files)) {
      const normalized = rel.replaceAll("\\", "/");
      const full = path.resolve(resolvedRoot, rel);
      const relative = path.relative(resolvedRoot, full);
      if (!normalized || normalized.startsWith("/") || relative.startsWith("..") || path.isAbsolute(relative)) {
        return { name: "manifest", status: "fail", detail: `.agents/.vibestack-manifest.json contains unsafe path "${rel}"` };
      }
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat) {
        missing.push(rel);
      } else if (!stat.isFile()) {
        modified.push(rel);
      } else {
        const currentHash = fileDigest(full);
        if (currentHash !== expectedHash) modified.push(rel);
      }
    }
    if (missing.length) {
      return { name: "manifest", status: "warn", detail: `v${parsed.version ?? "?"}: ${missing.length} managed file(s) missing (${missing.slice(0, 3).join(", ")})` };
    }
    if (modified.length) {
      return { name: "manifest", status: "ok", detail: `v${parsed.version ?? "?"}: ${Object.keys(parsed.files).length} tracked (${modified.length} locally customized)` };
    }
    return { name: "manifest", status: "ok", detail: `v${parsed.version ?? "?"}: ${Object.keys(parsed.files).length} managed files clean` };
  } catch (error) {
    return { name: "manifest", status: "fail", detail: `.agents/.vibestack-manifest.json: ${(error as Error).message}` };
  }
}

function hasAlchemyProject(root: string): boolean {
  const dirs = [root, ...workspaceMemberDirs(root).map((rel) => path.join(root, rel))];
  if (dirs.some((dir) => fs.existsSync(path.join(dir, "alchemy.run.ts")))) return true;
  if (fs.globSync("apps/*/alchemy.run.ts", { cwd: root }).length > 0) return true;
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return Boolean(parsed.dependencies && "alchemy" in parsed.dependencies)
      || Boolean(parsed.devDependencies && "alchemy" in parsed.devDependencies);
  } catch {
    return false;
  }
}

function hasCloudflareAlchemyProfile(profilePath: string): boolean {
  if (!fs.existsSync(profilePath)) return false;
  try {
    const raw = fs.readFileSync(profilePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return false;
    return /"cloudflare"/i.test(raw);
  } catch {
    return false;
  }
}

export function checkAlchemy(root: string, env: Readonly<Record<string, string | undefined>> = process.env): DoctorCheck | undefined {
  if (!hasAlchemyProject(root)) return undefined;
  const alchemyBin = findBin("alchemy", root) ?? onPath("alchemy");
  if (!alchemyBin) {
    return {
      name: "alchemy",
      status: "warn",
      detail: "Alchemy project detected, but `alchemy` CLI is not installed (run `pnpm install`)",
    };
  }
  const hasEnvAuth = Boolean(env.CLOUDFLARE_API_TOKEN || (env.CLOUDFLARE_API_KEY && env.CLOUDFLARE_EMAIL));
  const profilePath = path.join(os.homedir(), ".alchemy", "profiles.json");
  const hasProfile = hasCloudflareAlchemyProfile(profilePath);
  if (hasEnvAuth) {
    return { name: "alchemy", status: "ok", detail: `CLI ready (${alchemyBin}), Cloudflare env auth detected` };
  }
  if (hasProfile) {
    return { name: "alchemy", status: "ok", detail: `CLI ready (${alchemyBin}), profile found (${profilePath})` };
  }
  return {
    name: "alchemy",
    status: "warn",
    detail: `CLI ready (${alchemyBin}); local \`alchemy dev\` works offline — run \`alchemy profile edit --add Cloudflare\` or set CLOUDFLARE_API_TOKEN for live deploys`,
  };
}

async function checkWorktrees(root: string, hasNode: boolean): Promise<DoctorCheck | undefined> {
  const stale = await staleWorktrees(root).catch(() => undefined);
  if (!stale) return undefined;
  return stale.count
    ? { name: "worktrees", status: "warn", detail: `${stale.count} stale worktrees, ${formatBytes(stale.bytes)} reclaimable (run \`${cmdHint(hasNode, "clean")}\`)` }
    : { name: "worktrees", status: "ok", detail: "none stale" };
}

function checkWorktreeHook(root: string): DoctorCheck | undefined {
  const hook = worktreeHookStatus(root);
  return hook && { name: "worktree hook", status: hook.ok ? "ok" : "warn", detail: hook.detail };
}

function checkToolGuard(root: string): DoctorCheck | undefined {
  const guard = toolGuardStatus(root);
  return guard && { name: "tool guard", status: guard.ok ? "ok" : "warn", detail: guard.detail };
}

/** The packages the stack itself publishes: in its own repository they are tools with a looser lint, and elsewhere never a workspace member. */
const STACK_PACKAGES = new Set(["vibestack", "vibestack-studio", "create-vibestack"]);
const LINTED_SOURCE = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const VIBE_SOURCE = "**/*.{vibe,vibex}";
const UNLINTED = ["**/node_modules/**", "**/dist/**", "**/gen/**", "**/generated/**", "**/test/fixture/**", "**/test/fixtures/**", "**/storybook-static/**", "**/.*/**", "**/*.d.ts"];
/** The rules vibestackConfig sets on a project's own code, which only the user may loosen. */
const OWN_CODE_RULES = ["code/comments", "code/effects", "code/tests", "code/secrets", "code/hazards", "code/console", "no-console"];
const UNWEAKENED_RULE = /^(?:code|barrel|machine)\/|^no-console$/;

/**
 * What the probe reports of each file: the config file that judges it, ESLint's message when it lints none of it, and the
 * severity of each rule that only the user may loosen.
 */
interface LintProbe { file: string; config?: string; ignored?: string; rules?: Record<string, unknown> }

/** The program doctor runs in the project's own directory to ask its ESLint about each file, as `pnpm lint` loads the config there. */
/** What stands before the lint probe's answer on its output, so what a config or plugin prints as it loads is set aside. */
const PROBE_MARK = "vibestack-lint-probe:";

const LINT_PROBE = `
import fs from "node:fs";
import path from "node:path";
const { entry, files, rules: pattern } = JSON.parse(fs.readFileSync(0, "utf8"));
const { ESLint } = await import(entry);
const eslint = new ESLint({ cwd: process.cwd() });
const kept = new RegExp(pattern);
const configs = new Map();
const configOf = (file) => {
  const dir = path.dirname(file);
  if (!configs.has(dir)) configs.set(dir, eslint.findConfigFile?.(file));
  return configs.get(dir);
};
const ask = async (file) => {
  const config = await configOf(file);
  if (await eslint.isPathIgnored(file)) {
    const [result] = await eslint.lintText("", { filePath: file, warnIgnored: true });
    return { file, config, ignored: result?.messages[0]?.message ?? "" };
  }
  const rules = (await eslint.calculateConfigForFile(file))?.rules ?? {};
  return { file, config, rules: Object.fromEntries(Object.entries(rules).filter(([name]) => kept.test(name)).map(([name, setting]) => [name, Array.isArray(setting) ? setting[0] : setting])) };
};
const out = [];
for (let at = 0; at < files.length; at += 32) out.push(...await Promise.all(files.slice(at, at + 32).map(ask)));
process.stdout.write("\\n${PROBE_MARK}" + JSON.stringify(out) + "\\n");
`;

/** A rule's severity as ESLint reads a setting: 0 off, 1 warn, 2 error. */
const severityOf = (setting: unknown): number => {
  const level = Array.isArray(setting) ? setting[0] : setting;
  return typeof level === "number" ? level : ({ off: 0, warn: 1, error: 2 } as Record<string, number>)[String(level)] ?? 0;
};

/**
 * The files a project holds and git does not ignore under each of some directories, as git lists them. Where no repository
 * holds the project, or the one around it ignores it, git lists them through a repository of its own made for the asking,
 * so the project's .gitignore files still leave out build output; undefined without git, where the caller globs instead.
 */
function unignoredUnder(root: string, dirs: string[]): string[] | undefined {
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer: 256 << 20 });
  let own: boolean;
  try {
    git(["-C", root, "check-ignore", "-q", "."]);
    own = false;
  } catch (error) {
    own = (error as { status?: unknown }).status === 1;
  }
  let scratch: string | undefined;
  try {
    if (!own) {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-lint-files-"));
      git(["init", "-q", "--bare", scratch]);
    }
    const where = scratch ? ["--git-dir", scratch, "--work-tree", root, "-C", root] : ["-C", root];
    return git([...where, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...dirs]).split("\0").filter(Boolean);
  } catch {
    return undefined;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A source file of a workspace member that is the project's own code, and the member it is in. */
interface OwnFile { file: string; member: string }

/**
 * Every source file of each workspace member that is the project's own code, sorted, to ask the project's ESLint config
 * about: its scripts, and its VibeLang modules when the project lints them; not what git ignores, such as build output.
 * A file of a member nested in another is the inner member's, once.
 */
function ownSourceFiles(root: string): OwnFile[] {
  const members = workspaceMemberDirs(root).filter((dir) => {
    const manifest = readOptional(path.join(root, dir, "package.json"));
    let name: unknown;
    try { name = manifest === undefined ? undefined : (JSON.parse(manifest) as { name?: unknown }).name; } catch { name = undefined; }
    return !(typeof name === "string" && STACK_PACKAGES.has(name));
  });
  if (members.length === 0) return [];
  let vibe: boolean;
  try { createRequire(path.join(root, "package.json")).resolve("vibelang/eslint"); vibe = true; } catch { vibe = false; }
  const patterns = vibe ? [LINTED_SOURCE, VIBE_SOURCE] : [LINTED_SOURCE];
  const innermost = [...new Set(members)].sort((a, b) => b.length - a.length);
  const inside = (dir: string, file: string) => dir === "." || file.startsWith(`${dir}/`);
  const listed = unignoredUnder(root, members);
  const byMember = new Map<string, string[]>();
  for (const file of listed ?? innermost.flatMap((dir) => fs.globSync(patterns, { cwd: path.join(root, dir), exclude: UNLINTED }).map((found) => path.posix.join(dir, found.split(path.sep).join("/"))))) {
    const member = innermost.find((dir) => inside(dir, file));
    if (member === undefined) continue;
    const files = byMember.get(member) ?? [];
    files.push(member === "." ? file : file.slice(member.length + 1));
    byMember.set(member, files);
  }
  return [...new Set(members)].flatMap((member) => [...new Set(byMember.get(member) ?? [])]
    .filter((file) => patterns.some((pattern) => path.matchesGlob(file, pattern)) && !UNLINTED.some((pattern) => path.matchesGlob(file, pattern)))
    .sort().map((file) => ({ file: path.join(root, member, file), member })));
}

const ESLINT_CONFIG_FILES = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"];

function canonicalDir(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

/** Whether this project uses ESLint itself (an eslint.config.* in it or a package/catalog entry for eslint), rather than inheriting a parent directory's node_modules. */
function projectUsesEslint(root: string): boolean {
  const dirs = [".", ...workspaceMemberDirs(root)];
  if (dirs.some((dir) => ESLINT_CONFIG_FILES.some((file) => fs.existsSync(path.join(root, dir, file))))) return true;
  const workspace = readOptional(path.join(root, "pnpm-workspace.yaml"));
  if (workspace !== undefined && [...catalogs(workspace).values()].some((map) => map.has("eslint"))) return true;
  const manifest = readOptional(path.join(root, "package.json"));
  if (manifest !== undefined) {
    try {
      const pkg = JSON.parse(manifest) as Manifest;
      if ("eslint" in (pkg.dependencies ?? {}) || "eslint" in (pkg.devDependencies ?? {})) return true;
    } catch { /* ignore */ }
  }
  return false;
}

/**
 * Whether the project's ESLint config, as ESLint itself resolves it in the project's directory, lints all of each
 * workspace member's own code with the rules vibestackConfig sets there at "error": the edit that loosens it has no
 * previous value in the config, so only the result shows it. Files with the same problem are named together.
 */
export async function checkLint(root: string): Promise<DoctorCheck | undefined> {
  if (!projectUsesEslint(root)) return undefined;
  let entry: string;
  try { entry = createRequire(path.join(root, "package.json")).resolve("eslint"); } catch { return undefined; }
  const own = ownSourceFiles(root);
  const files = own.map(({ file }) => file);
  const memberOf = new Map(own.map(({ file, member }) => [file, member]));
  if (files.length === 0) return undefined;
  const advice = "apply vibestackConfig from vibestack/eslint to all of the project's own code, ignore none of it, and keep the code/*, barrel/*, machine/* and no-console rules at \"error\" (only the user may loosen the lint)";
  const outcome = await exec(process.execPath, ["--input-type=module", "-e", LINT_PROBE], root, process.env, JSON.stringify({ entry: pathToFileURL(entry).href, files, rules: UNWEAKENED_RULE.source }));
  let probes: LintProbe[];
  const answer = outcome.stdout.lastIndexOf(PROBE_MARK);
  try { probes = answer === -1 ? [] : JSON.parse(outcome.stdout.slice(answer + PROBE_MARK.length)) as LintProbe[]; } catch { probes = []; }
  if (outcome.status !== 0 || probes.length !== files.length) {
    const lines = outcome.stderr.split("\n").map((line) => line.trim()).filter(Boolean);
    const thrown = lines.find((line) => /^\w*Error\b.*?: /.test(line))?.replace(/^\w*Error\b.*?: /, "");
    if (outcome.status === 0 && thrown === undefined) {
      const said = [...lines, ...outcome.stdout.slice(0, answer === -1 ? undefined : answer).split("\n").map((line) => line.trim()).filter(Boolean)].at(-1);
      return { name: "lint", status: "fail", detail: `ESLint gave no answer for the project's files${said ? `; its last line was: ${said}` : ""}` };
    }
    return { name: "lint", status: "fail", detail: `ESLint cannot read the project's config: ${thrown ?? lines[0] ?? `exit ${outcome.status}`}` };
  }
  const groups = new Map<string, { say: (list: string, many: boolean) => string; files: string[] }>();
  const add = (key: string, say: (list: string, many: boolean) => string, rel: string) => { const group = groups.get(key) ?? { say, files: [] }; group.files.push(rel); groups.set(key, group); };
  const realRoot = canonicalDir(root);
  const outside = new Map<string, Set<string>>();
  for (const probe of probes) {
    const rel = path.relative(root, probe.file).split(path.sep).join("/");
    if (probe.config && path.relative(realRoot, canonicalDir(probe.config)).startsWith("..")) {
      add("outside", (list, many) => `${list} ${many ? "have" : "has"} no ESLint config in the project`, rel);
      continue;
    }
    const where = probe.config ? path.relative(root, probe.config).split(path.sep).join("/") : "the ESLint config";
    if (probe.ignored !== undefined) {
      if (/no matching configuration/i.test(probe.ignored)) add(`none ${where}`, (list, many) => `${list} ${many ? "match" : "matches"} no entry of ${where}, so ESLint lints none of ${many ? "them" : "it"}`, rel);
      else add(`ignored ${where}`, (list, many) => `${list} ${many ? "are" : "is"} ignored by ${where}`, rel);
      continue;
    }
    const rules = probe.rules ?? {};
    const byState = new Map<string, string[]>();
    for (const rule of new Set([...OWN_CODE_RULES, ...Object.keys(rules).filter((name) => UNWEAKENED_RULE.test(name))])) {
      const state = rule in rules ? ["off", "warn", ""][severityOf(rules[rule])] ?? "" : "not set";
      if (state) byState.set(state, [...byState.get(state) ?? [], rule]);
    }
    const summary = [...byState].map(([state, names]) => `${names.join(", ")} ${state}`).join(" and ");
    const unset = byState.size === 1 ? byState.get("not set") : undefined;
    if (unset && OWN_CODE_RULES.every((rule) => unset.includes(rule)) && probe.config && /\bvibestackConfig\b/.test(readOptional(probe.config) ?? "")) {
      const base = path.relative(root, path.dirname(probe.config)).split(path.sep).join("/");
      const inner = path.posix.relative(base, memberOf.get(probe.file) ?? path.posix.dirname(rel));
      outside.set(where, (outside.get(where) ?? new Set()).add(`"${inner === "" || inner.startsWith("..") ? "" : `${inner}/`}**"`));
      add(`own ${where}`, (list, many) => `${where} applies vibestackConfig but its own option leaves out ${list}, so its rules for the project's own code never reach ${many ? "them" : "it"}`, rel);
    } else if (summary) add(`rules ${where} ${summary}`, (list) => `${where} lints ${list} with ${summary}`, rel);
  }
  const problems = [...groups.values()].map(({ say, files: named }) => say(named.length > 3 ? `${named.slice(0, 3).join(", ")} and ${named.length - 3} more files` : named.join(", "), named.length > 1));
  const widen = [...outside].map(([where, globs]) => `add ${[...globs].join(", ")} to vibestackConfig's own option${where.includes("/") ? ` in ${where}` : ""}`).join(", and ");
  const remedy = outside.size === 0 ? advice : [...groups.keys()].every((key) => key.startsWith("own ")) ? `${widen}, which names the project's own code (only the user may loosen the lint)` : `${widen}, and ${advice}`;
  return problems.length
    ? { name: "lint", status: "fail", detail: `${problems.join("; ")}: ${remedy}` }
    : { name: "lint", status: "ok", detail: `code/* and no-console are errors in the ${files.length} source file${files.length === 1 ? "" : "s"} of the workspace packages` };
}

interface ActiveTargetContext {
  readonly targets: readonly TargetLang[];
  readonly dirsByTarget: ReadonlyMap<TargetLang, readonly string[]>;
  readonly verifyModesByTarget: ReadonlyMap<TargetLang, ReadonlySet<VerifyStageMode>>;
  readonly hasWebOwner: boolean;
  readonly hasNodeProject: boolean;
  readonly pythonUsesTy: boolean;
  readonly pythonTypesModes: ReadonlySet<string>;
  readonly pythonNeedsTests: boolean;
  readonly rustAuditSkipped: boolean;
}

const WEB_LANGS = new Set<TargetLang>(["vibelang", "ts"]);
const WEB_DEPS = ["react", "react-dom", "@antithesishq/bombadil", "playwright", "@playwright/test", "@vitest/browser-playwright"] as const;
const WEB_FILES = ["index.html", "public/index.html", "src/web", "test/bombadil.ts", "tests/bombadil.ts", "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"] as const;

function dirHasWebOrExploreEvidence(dir: string): boolean {
  if (WEB_FILES.some((rel) => fs.existsSync(path.join(dir, rel)))) return true;
  const pkgFile = path.join(dir, "package.json");
  if (!fs.existsSync(pkgFile)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    return WEB_DEPS.some((name) => name in deps);
  } catch {
    return false;
  }
}

function projectHasWebOrExploreEvidence(root: string, candidateDirs: readonly string[]): boolean {
  const dirs = new Set<string>([
    ...candidateDirs,
    root,
    ...workspaceMemberDirs(root).map((rel) => path.join(root, rel)),
  ]);
  for (const dir of dirs) {
    if (dirHasWebOrExploreEvidence(dir)) return true;
  }
  return false;
}

function projectHasFileInDirs(root: string, dirs: readonly string[], rel: string): boolean {
  for (const dir of new Set<string>([root, ...dirs])) {
    if (fs.existsSync(path.join(dir, rel))) return true;
  }
  return false;
}

function projectUsesAnchor(root: string, solanaDirs: readonly string[]): boolean {
  const dirs = [...new Set<string>([root, ...solanaDirs])];
  if (!dirs.some((dir) => fs.existsSync(path.join(dir, "Anchor.toml")))) return false;
  const cargoFiles: string[] = [];
  for (const dir of dirs) {
    const direct = path.join(dir, "Cargo.toml");
    if (fs.existsSync(direct)) cargoFiles.push(direct);
    const programsDir = path.join(dir, "programs");
    if (fs.existsSync(programsDir)) {
      try {
        for (const entry of fs.readdirSync(programsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const nested = path.join(programsDir, entry.name, "Cargo.toml");
          if (fs.existsSync(nested)) cargoFiles.push(nested);
        }
      } catch {
        continue;
      }
    }
  }
  return cargoFiles.some((file) => {
    try {
      return /\banchor-lang\b/.test(fs.readFileSync(file, "utf8"));
    } catch {
      return false;
    }
  });
}

function readRawDefaultLang(root: string): TargetLang | undefined {
  const configFile = path.join(root, "vibestack.json");
  if (!fs.existsSync(configFile)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as { defaults?: { lang?: TargetLang } };
    return parsed?.defaults?.lang;
  } catch {
    return undefined;
  }
}

function readRawVerifyModes(root: string): ReadonlySet<string> {
  const modes = new Set<string>();
  const configFile = path.join(root, "vibestack.json");
  if (!fs.existsSync(configFile)) return modes;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
      stages?: { verify?: string };
      defaults?: { stages?: { verify?: string } };
      spec?: { owners?: Record<string, string | { verify?: string; stages?: { verify?: string } }> };
    };
    const add = (mode: unknown) => { if (typeof mode === "string" && mode && mode !== "none") modes.add(mode); };
    add(parsed?.stages?.verify);
    add(parsed?.defaults?.stages?.verify);
    for (const owner of Object.values(parsed?.spec?.owners ?? {})) {
      if (owner && typeof owner === "object") {
        add(owner.verify);
        add(owner.stages?.verify);
      }
    }
  } catch {
    return modes;
  }
  return modes;
}

function resolveActiveTargetContext(root: string): ActiveTargetContext {
  const resolvedRoot = path.resolve(root);
  const hasPackageJson = fs.existsSync(path.join(resolvedRoot, "package.json"));
  const hasWorkspaceYaml = fs.existsSync(path.join(resolvedRoot, "pnpm-workspace.yaml"));
  let config: ResolvedVibestackConfig | undefined;
  try {
    config = loadConfig(resolvedRoot);
  } catch {
    config = undefined;
  }

  const targetsSet = new Set<TargetLang>();
  const dirsByTarget = new Map<TargetLang, string[]>();
  const verifyModesByTarget = new Map<TargetLang, Set<VerifyStageMode>>();
  const addTarget = (lang: TargetLang, dir: string, verify: VerifyStageMode) => {
    targetsSet.add(lang);
    const dirs = dirsByTarget.get(lang) ?? [];
    if (!dirs.includes(dir)) dirs.push(dir);
    dirsByTarget.set(lang, dirs);
    const modes = verifyModesByTarget.get(lang) ?? new Set<VerifyStageMode>();
    modes.add(verify);
    verifyModesByTarget.set(lang, modes);
  };

  const ownerConfigs = config ? Object.values(config.spec.ownerConfigs) : [];
  const rawDefaultLang = readRawDefaultLang(resolvedRoot);
  let hasWebOwner: boolean;
  let pythonUsesTy = false;
  const pythonTypesModes = new Set<string>();
  let sawPythonOwner = false;
  let pythonNeedsTests = false;
  let sawRustOwner = false;
  let sawRustAuditActive = false;
  const recordPythonOwner = (typesMode: string | undefined, testsMode: string | undefined) => {
    sawPythonOwner = true;
    if (typesMode) {
      pythonTypesModes.add(typesMode);
      if (typesMode === "ty") pythonUsesTy = true;
    }
    if (testsMode !== "skip") pythonNeedsTests = true;
  };
  const recordRustAudit = (auditMode: string | undefined) => {
    sawRustOwner = true;
    if (auditMode !== "skip") sawRustAuditActive = true;
  };

  if (ownerConfigs.length > 0) {
    for (const owner of ownerConfigs) {
      const absDir = owner.dir ? path.join(resolvedRoot, owner.dir) : resolvedRoot;
      for (const lang of owner.targets) addTarget(lang, absDir, owner.stages.verify);
      if (owner.targets.includes("python")) recordPythonOwner(owner.stages.types, owner.stages.tests);
      if (owner.targets.includes("rust") || owner.targets.includes("solana")) recordRustAudit(owner.stages.audit);
    }
    if (rawDefaultLang && !targetsSet.has(rawDefaultLang)) {
      addTarget(rawDefaultLang, resolvedRoot, config?.rootOwner.stages.verify ?? "none");
    }
    if (config?.rootOwner.targets.includes("python")) recordPythonOwner(config.rootOwner.stages.types, config.rootOwner.stages.tests);
    if (config?.rootOwner.targets.includes("rust") || config?.rootOwner.targets.includes("solana")) recordRustAudit(config.rootOwner.stages.audit);
    const rootExploreActive = Boolean(config?.explore?.command || config?.explore?.url)
      && config?.rootOwner.stages.explore !== "skip";
    hasWebOwner = rootExploreActive || ownerConfigs.some((owner) => {
      if (owner.stages.explore === "skip") return false;
      if (owner.explore?.command || owner.explore?.url) return true;
      const isWeb = WEB_LANGS.has(owner.lang) || owner.targets.some((lang) => WEB_LANGS.has(lang));
      if (!isWeb) return false;
      const absDir = owner.dir ? path.join(resolvedRoot, owner.dir) : resolvedRoot;
      return projectHasWebOrExploreEvidence(resolvedRoot, [absDir]);
    });
  } else {
    let rootLang: TargetLang;
    if (rawDefaultLang) {
      rootLang = rawDefaultLang;
    } else if (config && (config.mode === "specs-only" || config.defaults.lang !== "vibelang")) {
      rootLang = config.defaults.lang;
    } else if (!hasPackageJson) {
      rootLang = detectOwnerLang(resolvedRoot) ?? config?.defaults.lang ?? "vibelang";
    } else {
      rootLang = config?.defaults.lang ?? "vibelang";
    }
    addTarget(rootLang, resolvedRoot, config?.rootOwner.stages.verify ?? "none");
    if (rootLang === "python") recordPythonOwner(config?.rootOwner.stages.types, config?.rootOwner.stages.tests);
    if (rootLang === "rust" || rootLang === "solana") recordRustAudit(config?.rootOwner.stages.audit);
    const hasConfiguredExplore = Boolean(
      config?.explore?.command
      || config?.explore?.url
      || config?.rootOwner.explore?.command
      || config?.rootOwner.explore?.url,
    );
    const exploreSkipped = config?.rootOwner.stages.explore === "skip";
    hasWebOwner = !exploreSkipped
      && (hasConfiguredExplore || (WEB_LANGS.has(rootLang) && projectHasWebOrExploreEvidence(resolvedRoot, [resolvedRoot])));
  }

  const targets = [...targetsSet];
  const hasNodeProject = hasPackageJson || hasWorkspaceYaml || targets.some((lang) => WEB_LANGS.has(lang));
  return {
    targets,
    dirsByTarget,
    verifyModesByTarget,
    hasWebOwner,
    hasNodeProject,
    pythonUsesTy,
    pythonTypesModes,
    pythonNeedsTests: sawPythonOwner ? pythonNeedsTests : true,
    rustAuditSkipped: sawRustOwner && !sawRustAuditActive,
  };
}

export function projectNeedsChromium(root: string): boolean {
  return resolveActiveTargetContext(root).hasWebOwner;
}

function defaultFindBinary(name: string, extraDirs: readonly string[], root: string): string | undefined {
  const fromProject = findBin(name, root);
  if (fromProject) return fromProject;
  const fromPath = onPath(name);
  if (fromPath) return fromPath;
  const exeName = process.platform === "win32" && !name.endsWith(".exe") && !name.endsWith(".bat") ? `${name}.exe` : name;
  for (const dir of extraDirs) {
    const candidate = path.join(dir, exeName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function defaultReadVersion(bin: string, args: readonly string[], cwd: string): Promise<string | undefined> {
  const res = await exec(bin, [...args], cwd).catch(() => undefined);
  if (!res || res.status !== 0) return undefined;
  const line = `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/).find((entry) => entry.trim().length > 0);
  return line?.trim();
}

function findGradleWrapper(dirs: readonly string[], root: string): string | undefined {
  const wrapperName = process.platform === "win32" ? "gradlew.bat" : "gradlew";
  for (const dir of [...dirs, root]) {
    const candidate = path.join(dir, wrapperName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

interface ToolchainProbe {
  readonly name: string;
  readonly bin: string;
  readonly versionArgs: readonly string[];
  readonly extraDirs: readonly string[];
  readonly missingStatus: "warn" | "fail";
  readonly missingDetail: string;
  readonly overridePath?: string;
}

function buildTargetProbes(
  root: string,
  ctx: ActiveTargetContext,
  findBinary: (name: string, extraDirs: readonly string[]) => string | undefined,
  ci: boolean,
): ToolchainProbe[] {
  const { cargoDirs, foundryDirs, pythonDirs } = polyglotBinDirs(root, ctx);
  const probes: ToolchainProbe[] = [];
  const seen = new Set<string>();
  const add = (probe: ToolchainProbe) => {
    if (seen.has(probe.name)) return;
    seen.add(probe.name);
    probes.push(probe);
  };

  const addRustVerifiers = (verifyModes: ReadonlySet<string> | undefined) => {
    if (verifyModes?.has("kani")) {
      add({ name: "cargo-kani", bin: "cargo-kani", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "cargo-kani not found (required when verify is \"kani\"; install via `cargo install --locked kani-verifier && cargo kani setup`)" });
    }
    if (verifyModes?.has("verus")) {
      add({ name: "verus", bin: "verus", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "verus not found (required when verify is \"verus\"; install Verus from https://github.com/verus-lang/verus)" });
    }
  };

  for (const target of ctx.targets) {
    if (target === "rust") {
      add({ name: "cargo", bin: "cargo", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "cargo not found on PATH (install Rust via https://rustup.rs)" });
      add({ name: "rustc", bin: "rustc", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "rustc not found on PATH (install Rust via https://rustup.rs)" });
      addRustVerifiers(ctx.verifyModesByTarget.get("rust"));
    } else if (target === "python") {
      const hasUv = Boolean(findBinary("uv", pythonDirs));
      const requirePyright = ctx.pythonTypesModes.has("pyright") || ctx.pythonTypesModes.size === 0;
      add({ name: "uv", bin: "uv", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "warn", missingDetail: "uv not found (install from https://docs.astral.sh/uv/)" });
      add({ name: "python3", bin: "python3", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: hasUv ? "warn" : "fail", missingDetail: "python3 not found on PATH (install Python 3.12+ or manage via uv)" });
      add({ name: "ruff", bin: "ruff", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: "ruff not found (required for Python lint & format; install via `uv tool install ruff`)" });
      if (requirePyright) {
        add({ name: "pyright", bin: "pyright", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: "pyright not found (install via `uv tool install pyright`)" });
      }
      if (ctx.pythonTypesModes.has("basedpyright")) {
        add({ name: "basedpyright", bin: "basedpyright", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: 'basedpyright not found (required when stages.types="basedpyright"; install via `uv tool install basedpyright`)' });
      }
      if (ctx.pythonTypesModes.has("mypy")) {
        add({ name: "mypy", bin: "mypy", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: 'mypy not found (required when stages.types="mypy"; install via `uv tool install mypy`)' });
      }
      add({ name: "pytest", bin: "pytest", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: ctx.pythonNeedsTests ? "fail" : "warn", missingDetail: "pytest not found (install via `uv add --dev pytest` or `uv sync`)" });
      if (ctx.verifyModesByTarget.get("python")?.has("crosshair")) {
        add({ name: "crosshair", bin: "crosshair", versionArgs: ["check", "--help"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: 'crosshair not found (required when verify is "crosshair"; install via `uv add --dev crosshair-tool`)' });
      }
      if (ctx.verifyModesByTarget.get("python")?.has("audit")) {
        add({ name: "pip-audit", bin: "pip-audit", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "fail", missingDetail: 'pip-audit not found (required when verify is "audit"; install via `uv tool install pip-audit`)' });
      }
    } else if (target === "solidity") {
      const verifyModes = ctx.verifyModesByTarget.get("solidity");
      add({ name: "forge", bin: "forge", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: "fail", missingDetail: "forge not found (install Foundry from https://book.getfoundry.sh)" });
      add({ name: "anvil", bin: "anvil", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: "warn", missingDetail: "anvil not found (installed with Foundry for local EVM conformance & devnet)" });
      if (verifyModes?.has("halmos")) {
        add({ name: "halmos", bin: "halmos", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: ci ? "fail" : "warn", missingDetail: 'halmos not found (required when verify is "halmos"; install via `uv tool install halmos`)' });
      }
      if (verifyModes?.has("kontrol")) {
        add({ name: "kontrol", bin: "kontrol", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: ci ? "fail" : "warn", missingDetail: 'kontrol not found (required when verify is "kontrol"; install via `kup install kontrol`)' });
      }
    } else if (target === "solana") {
      add({ name: "cargo", bin: "cargo", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "cargo not found on PATH (install Rust via https://rustup.rs)" });
      add({ name: "solana", bin: "solana", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "warn", missingDetail: "solana CLI not found (install Agave CLI from https://docs.anza.xyz/cli/install)" });
      add({ name: "cargo-build-sbf", bin: "cargo-build-sbf", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "warn", missingDetail: "cargo-build-sbf not found (installed with Solana/Agave CLI for BPF/SBF program builds)" });
      if (projectUsesAnchor(root, ctx.dirsByTarget.get("solana") ?? [])) {
        add({ name: "anchor", bin: "anchor", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "warn", missingDetail: "anchor not found (install via `avm install latest`)" });
      }
      addRustVerifiers(ctx.verifyModesByTarget.get("solana"));
    } else if (target === "swift") {
      add({ name: "swift", bin: "swift", versionArgs: ["--version"], extraDirs: [], missingStatus: "fail", missingDetail: "swift not found on PATH (install Xcode or Swift toolchain)" });
      add({ name: "swiftc", bin: "swiftc", versionArgs: ["--version"], extraDirs: [], missingStatus: "fail", missingDetail: "swiftc not found on PATH (install Xcode or Swift toolchain)" });
    } else if (target === "kotlin") {
      const wrapper = findGradleWrapper(ctx.dirsByTarget.get("kotlin") ?? [], root);
      add({ name: "gradle", bin: "gradle", versionArgs: ["--version"], extraDirs: [], missingStatus: "fail", missingDetail: "gradle / ./gradlew not found (install Gradle or add a Gradle wrapper)", overridePath: wrapper });
      add({ name: "java", bin: "java", versionArgs: ["-version"], extraDirs: [], missingStatus: "fail", missingDetail: "java runtime not found on PATH (install JDK 17+)" });
      add({ name: "kotlinc", bin: "kotlinc", versionArgs: ["-version"], extraDirs: [], missingStatus: wrapper ? "warn" : "fail", missingDetail: "kotlinc not found on PATH (install Kotlin compiler for standalone .kt checks)" });
    }
  }
  return probes;
}

function resolveToolchainEnv(root: string, options: TargetToolchainCheckOptions) {
  const resolvedRoot = path.resolve(root);
  return {
    resolvedRoot,
    ctx: resolveActiveTargetContext(resolvedRoot),
    findBinary: options.findBinary ?? ((name: string, extraDirs: readonly string[]) => defaultFindBinary(name, extraDirs, resolvedRoot)),
    readVersion: options.readVersion ?? defaultReadVersion,
  };
}

export async function checkTargetToolchains(root: string, options: TargetToolchainCheckOptions = {}): Promise<DoctorCheck[]> {
  const { resolvedRoot, ctx, findBinary, readVersion } = resolveToolchainEnv(root, options);
  const ci = options.ci ?? Boolean(process.env.CI);
  const probes = buildTargetProbes(resolvedRoot, ctx, findBinary, ci);
  return Promise.all(probes.map(async (probe): Promise<DoctorCheck> => {
    const found = probe.overridePath ?? findBinary(probe.bin, probe.extraDirs);
    if (!found) return { name: probe.name, status: probe.missingStatus, detail: probe.missingDetail };
    const version = await readVersion(found, probe.versionArgs, resolvedRoot);
    if (!version && (probe.name === "cargo-kani" || probe.name === "verus")) {
      return { name: probe.name, status: "fail", detail: `${probe.bin} --version failed (${found}). Repair the selected verifier and rerun doctor` };
    }
    if (probe.name === "crosshair") {
      return version
        ? { name: probe.name, status: "ok", detail: `CrossHair check available (${found})` }
        : { name: probe.name, status: "fail", detail: `crosshair check --help failed (${found})` };
    }
    return {
      name: probe.name,
      status: "ok",
      detail: version ? `${version} (${found})` : found,
    };
  }));
}

const COMPETING_PYTHON_WEB_FRAMEWORKS = [
  "fastapi",
  "flask",
  "django",
  "litestar",
  "sanic",
  "tornado",
  "bottle",
  "falcon",
  "pyramid",
  "quart",
] as const;

function detectPythonWebFrameworks(pyprojectText: string): string[] {
  const found = new Set<string>();
  for (const rawLine of pyprojectText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    for (const fw of COMPETING_PYTHON_WEB_FRAMEWORKS) {
      if (new RegExp(`(?:["']\\s*|^\\s*)${fw}(?:\\s*\\[|\\s*[=<>!~;,"'\\s]|$)`, "i").test(line)) {
        found.add(fw);
      }
    }
  }
  return [...found].sort();
}

function venvBinDir(baseDir: string): string {
  return path.join(baseDir, ".venv", process.platform === "win32" ? "Scripts" : "bin");
}

function venvBinFile(baseDir: string, name: string): string {
  const exe = process.platform === "win32" && !name.endsWith(".exe") ? `${name}.exe` : name;
  return path.join(venvBinDir(baseDir), exe);
}

function polyglotBinDirs(root: string, ctx: ActiveTargetContext): {
  readonly cargoDirs: readonly string[];
  readonly foundryDirs: readonly string[];
  readonly pythonDirs: readonly string[];
} {
  const home = os.homedir();
  return {
    cargoDirs: [path.join(home, ".cargo", "bin"), path.join(home, ".local", "share", "solana", "install", "active_release", "bin")],
    foundryDirs: [path.join(home, ".foundry", "bin"), path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin"), "/opt/miniconda3/bin"],
    pythonDirs: [
      ...(ctx.dirsByTarget.get("python") ?? []).map(venvBinDir),
      venvBinDir(root),
      path.join(home, ".local", "bin"),
      path.join(home, ".cargo", "bin"),
    ],
  };
}

async function defaultRunInstall(cmd: string, args: readonly string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  const res = await exec(cmd, [...args], cwd).catch((error: unknown) => ({
    status: 1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
    stopped: undefined,
  }));
  return {
    ok: res.status === 0 && !res.stopped,
    output: `${res.stdout}\n${res.stderr}`.trim(),
  };
}

export async function installPolyglotToolchains(root: string, options: TargetToolchainCheckOptions = {}): Promise<string[]> {
  const { resolvedRoot, ctx, findBinary, readVersion } = resolveToolchainEnv(root, options);
  const runInstall = options.runInstall ?? defaultRunInstall;
  const { cargoDirs, foundryDirs, pythonDirs } = polyglotBinDirs(resolvedRoot, ctx);
  const actions: string[] = [];

  if (ctx.targets.includes("rust") || ctx.targets.includes("solana")) {
    const rustupBin = findBinary("rustup", cargoDirs);
    const cargoBin = findBinary("cargo", cargoDirs);
    if (rustupBin) {
      const hasClippy = Boolean(
        findBinary("cargo-clippy", cargoDirs)
        || (cargoBin && await readVersion(cargoBin, ["clippy", "--version"], resolvedRoot)),
      );
      const hasRustfmt = Boolean(
        findBinary("rustfmt", cargoDirs)
        || (cargoBin && await readVersion(cargoBin, ["fmt", "--version"], resolvedRoot)),
      );
      const missingComponents = [
        ...(!hasClippy ? ["clippy"] : []),
        ...(!hasRustfmt ? ["rustfmt"] : []),
      ];
      if (missingComponents.length) {
        const res = await runInstall(rustupBin, ["component", "add", ...missingComponents], resolvedRoot);
        if (res.ok) actions.push(`rustup component add ${missingComponents.join(" ")}`);
      }
    }
    if (cargoBin) {
      const rustDirs = [...(ctx.dirsByTarget.get("rust") ?? []), ...(ctx.dirsByTarget.get("solana") ?? [])];
      if (projectHasFileInDirs(resolvedRoot, rustDirs, ".config/nextest.toml") && !findBinary("cargo-nextest", cargoDirs)) {
        const res = await runInstall(cargoBin, ["install", "--locked", "cargo-nextest"], resolvedRoot);
        if (res.ok) actions.push("cargo install --locked cargo-nextest");
      }
      const needsAudit = Boolean(
        ctx.verifyModesByTarget.get("rust")?.has("audit")
        || ctx.verifyModesByTarget.get("solana")?.has("audit"),
      );
      if (needsAudit && !findBinary("cargo-audit", cargoDirs)) {
        const res = await runInstall(cargoBin, ["install", "--locked", "cargo-audit"], resolvedRoot);
        if (res.ok) actions.push("cargo install --locked cargo-audit");
      }
      if (projectHasFileInDirs(resolvedRoot, rustDirs, "deny.toml") && !ctx.rustAuditSkipped && !findBinary("cargo-deny", cargoDirs)) {
        const res = await runInstall(cargoBin, ["install", "--locked", "cargo-deny"], resolvedRoot);
        if (res.ok) actions.push("cargo install --locked cargo-deny");
      }
      if (ctx.targets.includes("solana")) {
        const solanaDirs = ctx.dirsByTarget.get("solana") ?? [];
        const needsTrident = projectHasFileInDirs(resolvedRoot, solanaDirs, "Trident.toml")
          || projectHasFileInDirs(resolvedRoot, solanaDirs, "trident-tests");
        if (needsTrident && !findBinary("trident", cargoDirs)) {
          const res = await runInstall(cargoBin, ["install", "--locked", "trident-cli"], resolvedRoot);
          if (res.ok) actions.push("cargo install --locked trident-cli");
        }
      }
    }
  }

  if (ctx.targets.includes("python")) {
    const uvBin = findBinary("uv", pythonDirs);
    if (uvBin) {
      const activeTypecheckers = ctx.pythonTypesModes.size > 0
        ? [...ctx.pythonTypesModes].filter((m) => m !== "skip")
        : ["pyright"];
      const pyOwners = [...new Set([...(ctx.dirsByTarget.get("python") ?? []), resolvedRoot])].sort();
      for (const dir of pyOwners) {
        if (!fs.existsSync(path.join(dir, "pyproject.toml"))) continue;
        const needsSync = !fs.existsSync(venvBinFile(dir, "pytest"))
          || !fs.existsSync(venvBinFile(dir, "ruff"))
          || activeTypecheckers.some((checker) => !fs.existsSync(venvBinFile(dir, checker)));
        if (needsSync) {
          const res = await runInstall(uvBin, ["sync", "--dev"], dir);
          if (res.ok) actions.push(`uv sync --dev (${path.relative(resolvedRoot, dir) || "."})`);
        }
      }
      const installUvTool = async (binName: string, pkgName = binName) => {
        if (findBinary(binName, pythonDirs)) return;
        const res = await runInstall(uvBin, ["tool", "install", pkgName], resolvedRoot);
        if (res.ok) actions.push(`uv tool install ${pkgName}`);
      };
      await installUvTool("ruff");
      for (const checker of activeTypecheckers) {
        if (checker === "pyright" || checker === "basedpyright" || checker === "ty" || checker === "mypy") {
          await installUvTool(checker);
        }
      }
      if (ctx.verifyModesByTarget.get("python")?.has("crosshair")) {
        await installUvTool("crosshair", "crosshair-tool");
      }
      if (ctx.verifyModesByTarget.get("python")?.has("audit")) {
        await installUvTool("pip-audit");
      }
    }
  }

  if (ctx.targets.includes("solidity")) {
    if (!findBinary("forge", foundryDirs)) {
      const foundryupBin = findBinary("foundryup", foundryDirs);
      if (foundryupBin) {
        const res = await runInstall(foundryupBin, [], resolvedRoot);
        if (res.ok) actions.push("foundryup");
      }
    }
    const uvBin = findBinary("uv", [...pythonDirs, ...foundryDirs]);
    const solVerify = ctx.verifyModesByTarget.get("solidity");
    if (uvBin && solVerify?.has("halmos") && !findBinary("halmos", foundryDirs)) {
      const res = await runInstall(uvBin, ["tool", "install", "halmos"], resolvedRoot);
      if (res.ok) actions.push("uv tool install halmos");
    }
    if (uvBin && (solVerify?.has("slither") || solVerify?.has("audit")) && !findBinary("slither", foundryDirs)) {
      const res = await runInstall(uvBin, ["tool", "install", "slither-analyzer"], resolvedRoot);
      if (res.ok) actions.push("uv tool install slither-analyzer");
    }
  }

  return actions;
}

export async function checkPolyglotToolchainExtras(root: string, options: TargetToolchainCheckOptions = {}): Promise<DoctorCheck[]> {
  const { resolvedRoot, ctx, findBinary, readVersion } = resolveToolchainEnv(root, options);
  const { cargoDirs, foundryDirs, pythonDirs } = polyglotBinDirs(resolvedRoot, ctx);
  const checks: DoctorCheck[] = [];

  const probeOptional = async (
    name: string,
    bin: string,
    extraDirs: readonly string[],
    missingDetail: string,
    missingStatus: "warn" | "fail" = "warn",
  ) => {
    const found = findBinary(bin, extraDirs);
    if (found) {
      const ver = await readVersion(found, ["--version"], resolvedRoot);
      checks.push({ name, status: "ok", detail: ver ? `${ver} (${found})` : found });
    } else {
      checks.push({ name, status: missingStatus, detail: missingDetail });
    }
  };

  const rawVerifyModes = readRawVerifyModes(resolvedRoot);
  if (ctx.targets.includes("rust") || ctx.targets.includes("solana")) {
    const isRust = ctx.targets.includes("rust");
    const cargoBin = findBinary("cargo", cargoDirs);
    const clippyBin = findBinary("cargo-clippy", cargoDirs);
    const clippyVersion = cargoBin
      ? await readVersion(cargoBin, ["clippy", "--version"], resolvedRoot)
      : clippyBin
        ? await readVersion(clippyBin, ["--version"], resolvedRoot)
        : undefined;
    checks.push(clippyVersion
      ? { name: "clippy", status: "ok", detail: `${clippyVersion} (${clippyBin ?? cargoBin})` }
      : { name: "clippy", status: isRust ? "fail" : "warn", detail: "cargo clippy not found (install via `rustup component add clippy`)" });

    const rustfmtBin = findBinary("rustfmt", cargoDirs);
    const rustfmtVersion = cargoBin
      ? await readVersion(cargoBin, ["fmt", "--version"], resolvedRoot)
      : rustfmtBin
        ? await readVersion(rustfmtBin, ["--version"], resolvedRoot)
        : undefined;
    checks.push(rustfmtVersion
      ? { name: "rustfmt", status: "ok", detail: `${rustfmtVersion} (${rustfmtBin ?? cargoBin})` }
      : { name: "rustfmt", status: isRust ? "fail" : "warn", detail: "rustfmt not found (required for Rust format check; install via `rustup component add rustfmt`)" });

    const rustDirs = [...(ctx.dirsByTarget.get("rust") ?? []), ...(ctx.dirsByTarget.get("solana") ?? [])];
    const hasAuditVerify = Boolean(
      ctx.verifyModesByTarget.get("rust")?.has("audit")
      || ctx.verifyModesByTarget.get("solana")?.has("audit")
      || rawVerifyModes.has("audit"),
    );
    const hasNextestConfig = projectHasFileInDirs(resolvedRoot, rustDirs, ".config/nextest.toml");
    if (options.includeOptionalNextest !== false || hasNextestConfig) {
      await probeOptional("cargo-nextest", "cargo-nextest", cargoDirs, "cargo-nextest not found (optional faster Rust test runner; install via `cargo install cargo-nextest`)");
    }
    const hasDenyToml = projectHasFileInDirs(resolvedRoot, rustDirs, "deny.toml");
    const denyRequired = hasDenyToml && !ctx.rustAuditSkipped;
    if (hasAuditVerify) {
      await probeOptional(
        "cargo-audit",
        "cargo-audit",
        cargoDirs,
        'cargo-audit not found (required when verify is "audit"; install via `cargo install --locked cargo-audit`)',
        findBinary("cargo-deny", cargoDirs) ? "warn" : "fail",
      );
    }
    if (hasAuditVerify || denyRequired) {
      await probeOptional(
        "cargo-deny",
        "cargo-deny",
        cargoDirs,
        denyRequired
          ? "deny.toml requires cargo-deny. Run `cargo install --locked cargo-deny` and rerun doctor"
          : "cargo-deny not found (install via `cargo install --locked cargo-deny`)",
        denyRequired ? "fail" : "warn",
      );
    }
  }

  if (ctx.targets.includes("solidity")) {
    const solVerify = ctx.verifyModesByTarget.get("solidity");
    const wantsAudit = solVerify?.has("audit") || rawVerifyModes.has("audit");
    if (solVerify?.has("slither") || rawVerifyModes.has("slither") || wantsAudit) {
      await probeOptional("slither", "slither", foundryDirs, 'slither not found (required when verify is "slither" or "audit"; install via `uv tool install slither-analyzer`)');
    }
    if (solVerify?.has("aderyn") || rawVerifyModes.has("aderyn") || wantsAudit) {
      await probeOptional("aderyn", "aderyn", foundryDirs, 'aderyn not found (required when verify is "aderyn" or "audit"; install via `cargo install aderyn`)');
    }
  }

  if (ctx.targets.includes("solana")) {
    const solanaDirs = ctx.dirsByTarget.get("solana") ?? [];
    if (rawVerifyModes.has("trident") || projectHasFileInDirs(resolvedRoot, solanaDirs, "trident-tests") || projectHasFileInDirs(resolvedRoot, solanaDirs, "Trident.toml")) {
      await probeOptional("trident", "trident", cargoDirs, 'trident not found (install via `cargo install trident-cli`)');
    }
    if (projectHasFileInDirs(resolvedRoot, solanaDirs, "codama.json")) {
      await probeOptional("codama", "codama", cargoDirs, "codama CLI not found (install via `pnpm add -D codama` for Solana IDL SDK generation)");
    }
  }

  if (ctx.targets.includes("swift")) {
    const swiftDirs = ctx.dirsByTarget.get("swift") ?? [];
    if (projectHasFileInDirs(resolvedRoot, swiftDirs, ".swiftlint.yml")) {
      await probeOptional("swiftlint", "swiftlint", [], "swiftlint not found (recommended when .swiftlint.yml is present)");
    }
    await probeOptional("swift-format", "swift-format", [], "swift-format not found (optional Swift formatter)");
  }

  if (ctx.targets.includes("kotlin")) {
    const kotlinDirs = ctx.dirsByTarget.get("kotlin") ?? [];
    if (projectHasFileInDirs(resolvedRoot, kotlinDirs, "detekt.yml")) {
      await probeOptional("detekt", "detekt", [], "detekt not found (recommended when detekt.yml is present)");
    }
    await probeOptional("ktlint", "ktlint", [], "ktlint not found (optional Kotlin linter/formatter)");
  }

  if (ctx.targets.includes("python")) {
    if (ctx.pythonUsesTy) {
      await probeOptional(
        "ty",
        "ty",
        pythonDirs,
        'ty not found (required when stages.types="ty"; install via `uv tool install ty`)',
        "fail",
      );
    }

    const pyDirs = new Set<string>([...(ctx.dirsByTarget.get("python") ?? []), resolvedRoot]);
    if (projectHasFileInDirs(resolvedRoot, [...pyDirs], "gen/_vibestack.semgrep.yml")) {
      await probeOptional("semgrep", "semgrep", pythonDirs, "semgrep not found (optional Python security policy runner; install via `uv tool install semgrep`)");
    }
    for (const dir of [...pyDirs].sort()) {
      const pyproject = path.join(dir, "pyproject.toml");
      if (!fs.existsSync(pyproject)) continue;
      let text: string;
      try { text = fs.readFileSync(pyproject, "utf8"); } catch { continue; }
      const frameworks = detectPythonWebFrameworks(text);
      if (frameworks.length >= 2) {
        const rel = path.relative(resolvedRoot, pyproject).split(path.sep).join("/") || "pyproject.toml";
        checks.push({
          name: "python-stack",
          status: "warn",
          detail: `${rel} mixes competing Python web frameworks (${frameworks.join(", ")}); choose one canonical framework (FastAPI recommended)`,
        });
      }
    }
  }

  if (ctx.hasWebOwner && !ctx.hasNodeProject) {
    const bombadilBin = findBinary("bombadil", [path.join(os.homedir(), ".local", "bin")]);
    if (!bombadilBin) {
      checks.push({
        name: "bombadil",
        status: "warn",
        detail: "bombadil binary not found on PATH (needed for explore stage; install @antithesishq/bombadil)",
      });
    }
  }

  return checks;
}

export function checkPolyglotLintConfigs(root: string): DoctorCheck | undefined {
  const resolvedRoot = path.resolve(root);
  const ctx = resolveActiveTargetContext(resolvedRoot);
  const problems: string[] = [];

  if (ctx.targets.includes("python")) {
    const pyDirs = new Set<string>([...(ctx.dirsByTarget.get("python") ?? []), resolvedRoot]);
    for (const dir of [...pyDirs].sort()) {
      const pyrightPath = path.join(dir, "pyrightconfig.json");
      if (fs.existsSync(pyrightPath)) {
        const rel = path.relative(resolvedRoot, pyrightPath).split(path.sep).join("/");
        try {
          const parsed = JSON.parse(fs.readFileSync(pyrightPath, "utf8")) as {
            typeCheckingMode?: unknown;
            ignore?: unknown;
            exclude?: unknown;
          };
          if (parsed.typeCheckingMode === "off" || parsed.typeCheckingMode === "basic") {
            problems.push(`${rel} sets typeCheckingMode=${JSON.stringify(parsed.typeCheckingMode)} (must be "strict")`);
          }
          for (const key of ["ignore", "exclude"] as const) {
            const list = parsed[key];
            if (Array.isArray(list) && list.some((entry) => typeof entry === "string" && /^(?:\.\/)?gen(?:\/\*?\*?)?$/.test(entry.trim()))) {
              problems.push(`${rel} ${key}s gen/ from typechecking`);
            }
          }
        } catch {
          problems.push(`${rel} is not valid JSON`);
        }
      }
      const pyprojectPath = path.join(dir, "pyproject.toml");
      if (fs.existsSync(pyprojectPath)) {
        const rel = path.relative(resolvedRoot, pyprojectPath).split(path.sep).join("/");
        try {
          const text = fs.readFileSync(pyprojectPath, "utf8");
          if (/\[tool\.pyright\][\s\S]*?typeCheckingMode\s*=\s*["'](?:off|basic)["']/.test(text)) {
            problems.push(`${rel} lowers [tool.pyright] typeCheckingMode below "strict"`);
          }
        } catch { /* ignore */ }
      }
    }
  }

  if (ctx.targets.includes("rust") || ctx.targets.includes("solana")) {
    const rustDirs = new Set<string>([...(ctx.dirsByTarget.get("rust") ?? []), ...(ctx.dirsByTarget.get("solana") ?? []), resolvedRoot]);
    const seen = new Set<string>();
    for (const dir of [...rustDirs].sort()) {
      for (const issue of auditCargoTomlLints(dir)) {
        const abs = path.resolve(dir, issue.file);
        const key = `${abs}:${issue.line}:${issue.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const rel = path.relative(resolvedRoot, abs).split(path.sep).join("/");
        problems.push(`${rel}: ${issue.message}`);
      }
    }
  }

  if (problems.length === 0) return undefined;
  return { name: "polyglot-lint", status: "fail", detail: problems.join("; ") };
}

export async function checkVibestackVersion(
  root: string,
  options: { cacheFile?: string; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<DoctorCheck | undefined> {
  const env = options.env ?? process.env;
  const info = detectProjectVibestack(root);
  if (info.mode === "authoring" || info.mode === "none" || !info.version) return undefined;
  if (info.isLocalLink && env.VIBESTACK_CHECK_VERSION !== "1" && !env.VIBESTACK_LATEST_VERSION) return undefined;
  if (shouldSkipVersionCheck(env)) {
    return { name: "version", status: "ok", detail: `v${info.version} (freshness check skipped)` };
  }
  const latest = env.VIBESTACK_LATEST_VERSION
    ? parseSemver(env.VIBESTACK_LATEST_VERSION)?.raw
    : await refreshVersionCache(options.cacheFile ?? defaultVersionCachePath(env), 3000);
  if (!latest) {
    return { name: "version", status: "ok", detail: `v${info.version} (offline; could not reach GitHub Releases)` };
  }
  const drift = classifyVersionDrift(info.version, latest, { movingLatestUrl: info.movingLatestUrl });
  if (drift === "ok") {
    return { name: "version", status: "ok", detail: `v${info.version} (latest)` };
  }
  if (drift === "major") {
    return { name: "version", status: "warn", detail: formatVersionDiagnostic(drift, info, latest) };
  }
  return { name: "version", status: "warn", detail: formatVersionDiagnostic(drift, info, latest) };
}

export async function doctor(root: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeCheck: DoctorCheck = nodeMajor >= MIN_NODE
    ? { name: "node", status: "ok", detail: `v${process.versions.node} (${process.execPath})` }
    : { name: "node", status: "fail", detail: `v${process.versions.node} found; requires Node >=${MIN_NODE}` };

  try {
    loadConfig(root);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const command = cmdHint(fs.existsSync(path.join(root, "package.json")), "doctor");
    return {
      ok: false,
      checks: [nodeCheck, { name: "configuration", status: "fail", detail }],
      next: `repair the named configuration entry in ${JSON.stringify(root)}, then run \`${command}\` there before installing tools`,
    };
  }
  const targetCtx = resolveActiveTargetContext(root);
  const hasNode = targetCtx.hasNodeProject;
  const install = options.install ?? "none";
  const installDafny = install !== "none";
  const installAll = install === "all";
  if (installAll) {
    await installPolyglotToolchains(root);
  }
  const [pnpmCheck, dafnyCheck, quintCheck, chromiumCheck, targetChecks, polyglotExtras, worktreesCheck, initialSolverCheck, lintCheck, versionCheck] = await Promise.all([
    hasNode ? checkPnpm(root, true) : Promise.resolve(undefined),
    checkDafny(installDafny, hasNode),
    checkQuint(root, installAll, hasNode),
    targetCtx.hasWebOwner ? checkChromium(root, installAll, hasNode) : Promise.resolve(undefined),
    checkTargetToolchains(root),
    checkPolyglotToolchainExtras(root, { includeOptionalNextest: false }),
    checkWorktrees(root, hasNode),
    installDafny ? Promise.resolve(undefined) : checkSolver(hasNode),
    hasNode ? checkLint(root) : Promise.resolve(undefined),
    checkVibestackVersion(root),
  ]);
  const solverCheck = initialSolverCheck ?? await checkSolver(hasNode);

  const alchemyCheck = checkAlchemy(root);
  const hookCheck = checkWorktreeHook(root);
  const guardCheck = checkToolGuard(root);
  const polyglotLintCheck = checkPolyglotLintConfigs(root);
  const checks: DoctorCheck[] = [
    nodeCheck,
    ...(versionCheck ? [versionCheck] : []),
    ...(pnpmCheck ? [pnpmCheck] : []),
    dafnyCheck,
    solverCheck,
    quintCheck,
    ...(chromiumCheck ? [chromiumCheck] : []),
    ...targetChecks,
    ...polyglotExtras,
    ...(hasNode ? [checkStack(root)] : []),
    ...(lintCheck ? [lintCheck] : []),
    ...(polyglotLintCheck ? [polyglotLintCheck] : []),
    checkSkillLinks(root, hasNode),
    checkManifest(root, hasNode),
    ...(alchemyCheck ? [alchemyCheck] : []),
    ...(worktreesCheck ? [worktreesCheck] : []),
    ...(hookCheck ? [hookCheck] : []),
    ...(guardCheck ? [guardCheck] : []),
  ];
  const failed = checks.find((c) => c.status === "fail");
  const recover = !installAll && [dafnyCheck, quintCheck, chromiumCheck].some((c) =>
    c && c.status !== "ok" && c.detail.includes("doctor --install"));
  const run = (args: string) => `\`${cmdHint(hasNode, args)}\``;
  const next = failed?.name === "node" || failed?.name === "pnpm"
    ? `repair ${failed.name} as shown above and rerun ${run("doctor")}`
    : recover
      ? `run ${run("doctor --install")} to provision missing tools, then run ${run("check")}`
      : failed
        ? `fix ${failed.name} and the other failed checks above. Rerun ${run("doctor")} and continue with ${run("check")} when it passes`
        : `run ${run("check")} in the project and follow its next step`;
  return { ok: !failed, checks, next };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = { ok: "✓", warn: "!", fail: "✗" } as const;
  const lines = report.checks.map((c) => `${icon[c.status]} ${c.name.padEnd(10)} ${c.detail}`);
  if (report.next) lines.push("", `next: ${report.next}`);
  return lines.join("\n");
}
