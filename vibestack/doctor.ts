import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkChromiumReady, chromiumVerificationFiles, installChromium, resolveChromiumPath } from "./chromium.ts";
import { detectOwnerLang, loadConfig, workspaceMemberDirs, type ResolvedVibestackConfig, type TargetLang, type VerifyStageMode } from "./config.ts";
import { evaluatorIdentity, type PinnedEvaluator, pinnedEvaluators } from "./installed.ts";
import { cachedDafnyDir, exec, findBin, findDafny, onPath } from "./run.ts";
import { GENERATED_AGENT_DIRECTORIES, vibestackCommand, worktreeHookStatus } from "./skill-links.ts";
import { readDafnyVersionFast, resolveSolver } from "./toolchain.ts";
import { fileDigest } from "./util.ts";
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
  ci?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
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

/** Another package manager's lock file, or a `packageManager` that is not pnpm, at the project's root: the stack has one package manager. */
export function otherPackageManager(root: string): string | undefined {
  const lock = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"].find((file) => fs.existsSync(path.join(root, file)));
  if (lock) return `${lock} is another package manager's lock file: the stack uses pnpm alone; delete it and run pnpm install`;
  let manager: unknown;
  try { manager = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { packageManager?: unknown }).packageManager; } catch { return undefined; }
  return typeof manager === "string" && !manager.startsWith("pnpm@") ? `package.json names ${manager} as its packageManager: the stack uses pnpm alone` : undefined;
}

/** Dependencies that replace a part of the stack, and what does that job in it. */
const REPLACED = [
  { name: /^(?:nx|lerna|@nx\/.+|@nrwl\/.+)$/, by: "Turborepo runs the tasks" },
  { name: /^(?:jest|mocha|ava|@jest\/.+)$/, by: "Vitest runs the tests" },
  { name: /^(?:@pulumi\/.+|cdktf|@cdktf\/.+|serverless)$/, by: "Alchemy deploys" },
  { name: /^@cloudflare\/vite-plugin$/, by: "Alchemy runs Workers locally" },
];
/** The lowest major version of the stack's parts that a project may depend on. */
const MAJORS: Record<string, number> = { tailwindcss: 4, alchemy: 2 };

/** The versions pnpm-workspace.yaml's catalogs give each dependency: "" for the default `catalog:`, a name for each of `catalogs:`. */
function catalogs(workspace: string): Map<string, Map<string, string>> {
  const found = new Map<string, Map<string, string>>();
  let block: "catalog" | "catalogs" | undefined, current: Map<string, string> | undefined, depth = 0;
  for (const raw of workspace.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const entry = /^\s*["']?([^"'\s:]+(?:\/[^"'\s:]+)?)["']?\s*:\s*["']?([^"'\s]*)["']?\s*$/.exec(line);
    if (indent === 0) {
      block = line.startsWith("catalog:") ? "catalog" : line.startsWith("catalogs:") ? "catalogs" : undefined;
      current = block === "catalog" ? found.set("", found.get("") ?? new Map()).get("") : undefined;
      continue;
    }
    if (block === "catalogs" && entry && !entry[2]) { depth = indent; current = new Map(); found.set(entry[1]!, current); continue; }
    if (current && entry?.[2] && (block === "catalog" || indent > depth)) current.set(entry[1]!, entry[2]);
  }
  return found;
}

/** The highest major version a dependency range allows; undefined when it is not a plain semver range or has no upper bound. */
export function highestMajor(range: string): number | undefined {
  const spec = range.replace(/^npm:(?:@[^/]+\/)?[^@]+@/, "");
  if (/[:/]/.test(spec) || /^\s*(?:\*|x|latest|next)?\s*$/i.test(spec)) return undefined;
  const majors = spec.split("||").map((branch) => {
    const bounds = branch.trim();
    if (/(?:^|\s)>=?\s*v?\d/.test(bounds) && !/</.test(bounds)) return Infinity;
    const uppers = [...bounds.matchAll(/<(=?)\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/g)];
    if (uppers.length) return Math.min(...uppers.map((upper) => Number(upper[2]) - (upper[1] === "" && !Number(upper[3] ?? 0) && !Number(upper[4] ?? 0) ? 1 : 0)));
    const major = /^[\^~=v\s<]*(\d+)/.exec(bounds.replace(/^>=?\s*v?\d[^\s]*\s*/, ""))?.[1];
    return major === undefined ? Infinity : Number(major);
  });
  const highest = Math.max(...majors);
  return Number.isFinite(highest) ? highest : undefined;
}

/** What in the project's package.json files replaces a part of the stack, or depends on an older major version of one. */
export function stackProblems(root: string): string[] {
  const workspace = fs.existsSync(path.join(root, "pnpm-workspace.yaml")) ? fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8") : "";
  const catalog = catalogs(workspace);
  const manifests = ["package.json", ...workspaceMemberDirs(root).map((dir) => path.join(dir, "package.json"))];
  return manifests.filter((file) => fs.existsSync(path.join(root, file))).flatMap((file) => {
    let manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
    try { manifest = JSON.parse(fs.readFileSync(path.join(root, file), "utf8")) as typeof manifest; } catch { return []; }
    const dependencies = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies });
    return [
      ...dependencies.flatMap(([name]) => REPLACED.filter((part) => part.name.test(name)).map(({ by }) => `${file} depends on ${name}: ${by}`)),
      ...dependencies.flatMap(([name, range]) => {
        const named = /^catalog:(.*)$/.exec(range)?.[1];
        const version = named === undefined ? range : catalog.get(named === "default" ? "" : named)?.get(name);
        const major = version === undefined ? undefined : highestMajor(version);
        return name in MAJORS && major !== undefined && major < MAJORS[name]! ? [`${file} depends on ${name} ${version}: the stack uses version ${MAJORS[name]}`] : [];
      }),
      ...Object.entries(manifest.scripts ?? {}).filter(([, script]) => /\bwrangler\s+(?:deploy|publish)\b|\bterraform\s/.test(script)).map(([name]) => `${file} script ${name} deploys without Alchemy`),
    ];
  });
}

function checkStack(root: string): DoctorCheck {
  const problems = stackProblems(root);
  return problems.length ? { name: "stack", status: "fail", detail: problems.join("; ") } : { name: "stack", status: "ok", detail: "no dependency replaces a part of the stack" };
}

async function checkPnpm(root: string, required = true): Promise<DoctorCheck> {
  const other = otherPackageManager(root);
  if (other) return { name: "pnpm", status: "fail", detail: other };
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

async function checkDafny(install: boolean): Promise<DoctorCheck> {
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
      detail: `Dafny 4.11 not found on PATH or in ${cachedDafnyDir()} (run \`${vibestackCommand("doctor --install-dafny")}\`)`,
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
async function checkSolver(): Promise<DoctorCheck> {
  const managed = (fs.existsSync(cachedDafnyDir()) ? fs.realpathSync(cachedDafnyDir()) : cachedDafnyDir()) + path.sep;
  return resolveSolver().then(
    ({ path: chosen, version }) => ({ name: "z3", status: "ok", detail: `${version} (${chosen})${chosen.startsWith(managed) ? "" : `; \`${vibestackCommand("doctor --install-dafny")}\` installs the Z3 bundled with Dafny ${DAFNY_VERSION}, which CI proves with`}` }),
    (error: Error) => ({ name: "z3", status: "fail", detail: error.message }));
}

async function checkQuint(root: string, install: boolean): Promise<DoctorCheck> {
  const quint = findBin("quint", root);
  if (!quint) return { name: "quint", status: "fail", detail: "quint CLI not found; run pnpm install" };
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
    return { name: "quint", status: "warn", detail: `CLI found (${quint}), Rust evaluator missing: run \`${vibestackCommand("doctor --install")}\`, or the first check downloads it through GitHub's rate-limited API` };
  }
  return { name: "quint", status: "ok", detail: `CLI and Rust evaluator ready (${quint})` };
}

async function checkChromium(root: string, install: boolean): Promise<DoctorCheck> {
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
      return { name: "chromium", status: "warn", detail: `Chromium found (${exe}), headless shell missing (run \`${vibestackCommand("doctor --install")}\`)` };
    }
    return { name: "chromium", status: "ok", detail: exe };
  }
  return { name: "chromium", status: "warn", detail: `Chromium not installed (optional unless running browser tests/explore; run \`${vibestackCommand("doctor --install")}\`)` };
}

function checkSkillLinks(root: string): DoctorCheck {
  const canonical = path.join(root, ".agents/skills");
  if (!fs.existsSync(canonical)) {
    return { name: "skills", status: "warn", detail: `.agents/skills not present (run \`${vibestackCommand("init")}\`)` };
  }
  const missing: string[] = [];
  for (const agent of GENERATED_AGENT_DIRECTORIES) {
    const dest = path.join(root, agent, "skills");
    if (!fs.lstatSync(dest, { throwIfNoEntry: false })) missing.push(`${agent}/skills`);
  }
  const claudeMd = path.join(root, "CLAUDE.md");
  if (fs.existsSync(path.join(root, "AGENTS.md")) && !fs.lstatSync(claudeMd, { throwIfNoEntry: false })) {
    missing.push("CLAUDE.md");
  }
  if (missing.length) {
    return { name: "skills", status: "warn", detail: `missing links: ${missing.join(", ")} (run \`${vibestackCommand("link")}\`)` };
  }
  return { name: "skills", status: "ok", detail: `all ${GENERATED_AGENT_DIRECTORIES.length} agent skill links present` };
}

function checkManifest(root: string): DoctorCheck {
  const manifestFile = path.join(root, ".agents/.vibestack-manifest.json");
  if (!fs.existsSync(manifestFile)) {
    return { name: "manifest", status: "warn", detail: `.agents/.vibestack-manifest.json not present (run \`${vibestackCommand("init")}\` to track managed assets)` };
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
  if (fs.existsSync(path.join(root, "alchemy.run.ts"))) return true;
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

async function checkWorktrees(root: string): Promise<DoctorCheck | undefined> {
  const stale = await staleWorktrees(root).catch(() => undefined);
  if (!stale) return undefined;
  return stale.count
    ? { name: "worktrees", status: "warn", detail: `${stale.count} stale worktrees, ${formatBytes(stale.bytes)} reclaimable (run \`${vibestackCommand("clean")}\`)` }
    : { name: "worktrees", status: "ok", detail: "none stale" };
}

function checkWorktreeHook(root: string): DoctorCheck | undefined {
  const hook = worktreeHookStatus(root);
  return hook && { name: "worktree hook", status: hook.ok ? "ok" : "warn", detail: hook.detail };
}

interface ActiveTargetContext {
  readonly targets: readonly TargetLang[];
  readonly dirsByTarget: ReadonlyMap<TargetLang, readonly string[]>;
  readonly verifyModesByTarget: ReadonlyMap<TargetLang, ReadonlySet<VerifyStageMode>>;
  readonly hasWebOwner: boolean;
  readonly hasNodeProject: boolean;
}

const WEB_LANGS = new Set<TargetLang>(["vibelang", "ts"]);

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

  if (ownerConfigs.length > 0) {
    for (const owner of ownerConfigs) {
      const absDir = owner.dir ? path.join(resolvedRoot, owner.dir) : resolvedRoot;
      for (const lang of owner.targets) addTarget(lang, absDir, owner.stages.verify);
    }
    if (rawDefaultLang && !targetsSet.has(rawDefaultLang)) {
      addTarget(rawDefaultLang, resolvedRoot, config?.rootOwner.stages.verify ?? "none");
    }
    hasWebOwner = ownerConfigs.some((owner) =>
      (WEB_LANGS.has(owner.lang) || owner.targets.some((lang) => WEB_LANGS.has(lang))) && owner.stages.explore !== "skip");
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
    hasWebOwner = WEB_LANGS.has(rootLang) && config?.rootOwner.stages.explore !== "skip";
  }

  const targets = [...targetsSet];
  const hasNodeProject = hasPackageJson || hasWorkspaceYaml || targets.some((lang) => WEB_LANGS.has(lang));
  return { targets, dirsByTarget, verifyModesByTarget, hasWebOwner, hasNodeProject };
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
  const home = os.homedir();
  const cargoDirs = [path.join(home, ".cargo", "bin"), path.join(home, ".local", "share", "solana", "install", "active_release", "bin")];
  const foundryDirs = [path.join(home, ".foundry", "bin"), path.join(home, ".local", "bin")];
  const pythonDirs = [
    ...(ctx.dirsByTarget.get("python") ?? []).map((dir) => path.join(dir, ".venv", "bin")),
    path.join(root, ".venv", "bin"),
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
  ];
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
      add({ name: "uv", bin: "uv", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "warn", missingDetail: "uv not found (install from https://docs.astral.sh/uv/)" });
      add({ name: "python3", bin: "python3", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: hasUv ? "warn" : "fail", missingDetail: "python3 not found on PATH (install Python 3.12+ or manage via uv)" });
      add({ name: "ruff", bin: "ruff", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "warn", missingDetail: "ruff not found (install via `uv tool install ruff`)" });
      add({ name: "pyright", bin: "pyright", versionArgs: ["--version"], extraDirs: pythonDirs, missingStatus: "warn", missingDetail: "pyright not found (install via `uv tool install pyright`)" });
    } else if (target === "solidity") {
      const verifyModes = ctx.verifyModesByTarget.get("solidity");
      const requireHalmos = Boolean(ci && verifyModes?.has("halmos"));
      add({ name: "forge", bin: "forge", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: "fail", missingDetail: "forge not found (install Foundry from https://book.getfoundry.sh)" });
      add({ name: "halmos", bin: "halmos", versionArgs: ["--version"], extraDirs: foundryDirs, missingStatus: requireHalmos ? "fail" : "warn", missingDetail: "halmos not found (optional unless verify is \"halmos\"; install via `uv tool install halmos`)" });
    } else if (target === "solana") {
      add({ name: "cargo", bin: "cargo", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "fail", missingDetail: "cargo not found on PATH (install Rust via https://rustup.rs)" });
      add({ name: "anchor", bin: "anchor", versionArgs: ["--version"], extraDirs: cargoDirs, missingStatus: "warn", missingDetail: "anchor not found (optional for Pinocchio programs; install via `avm install latest`)" });
      addRustVerifiers(ctx.verifyModesByTarget.get("solana"));
    } else if (target === "swift") {
      add({ name: "swift", bin: "swift", versionArgs: ["--version"], extraDirs: [], missingStatus: "fail", missingDetail: "swift not found on PATH (install Xcode or Swift toolchain)" });
    } else if (target === "kotlin") {
      const wrapper = findGradleWrapper(ctx.dirsByTarget.get("kotlin") ?? [], root);
      add({ name: "gradle", bin: "gradle", versionArgs: ["--version"], extraDirs: [], missingStatus: "fail", missingDetail: "gradle / ./gradlew not found (install Gradle or add a Gradle wrapper)", overridePath: wrapper });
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

export async function checkPolyglotToolchainExtras(root: string, options: TargetToolchainCheckOptions = {}): Promise<DoctorCheck[]> {
  const { resolvedRoot, ctx, findBinary, readVersion } = resolveToolchainEnv(root, options);
  const home = os.homedir();
  const cargoDirs = [path.join(home, ".cargo", "bin"), path.join(home, ".local", "share", "solana", "install", "active_release", "bin")];
  const checks: DoctorCheck[] = [];

  if (ctx.targets.includes("rust") || ctx.targets.includes("solana")) {
    const isRust = ctx.targets.includes("rust");
    const cargoBin = findBinary("cargo", cargoDirs);
    const clippyBin = findBinary("cargo-clippy", cargoDirs);
    const clippyVersion = cargoBin
      ? await readVersion(cargoBin, ["clippy", "--version"], resolvedRoot)
      : clippyBin
        ? await readVersion(clippyBin, ["--version"], resolvedRoot)
        : undefined;
    if (clippyVersion) {
      checks.push({
        name: "clippy",
        status: "ok",
        detail: `${clippyVersion} (${clippyBin ?? cargoBin})`,
      });
    } else {
      checks.push({
        name: "clippy",
        status: isRust ? "fail" : "warn",
        detail: "cargo clippy not found (install via `rustup component add clippy`)",
      });
    }

    const nextestBin = findBinary("cargo-nextest", cargoDirs);
    if (nextestBin) {
      const nextestVer = await readVersion(nextestBin, ["--version"], resolvedRoot);
      checks.push({
        name: "cargo-nextest",
        status: "ok",
        detail: nextestVer ? `${nextestVer} (${nextestBin})` : nextestBin,
      });
    } else {
      checks.push({
        name: "cargo-nextest",
        status: "warn",
        detail: "cargo-nextest not found (optional faster Rust test runner; install via `cargo install cargo-nextest`)",
      });
    }
  }

  if (ctx.targets.includes("python")) {
    const pyDirs = new Set<string>([...(ctx.dirsByTarget.get("python") ?? []), resolvedRoot]);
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

  return checks;
}

export async function doctor(root: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeCheck: DoctorCheck = nodeMajor >= MIN_NODE
    ? { name: "node", status: "ok", detail: `v${process.versions.node} (${process.execPath})` }
    : { name: "node", status: "fail", detail: `v${process.versions.node} found; requires Node >=${MIN_NODE}` };

  const targetCtx = resolveActiveTargetContext(root);
  const install = options.install ?? "none";
  const installDafny = install !== "none";
  const installAll = install === "all";
  const [pnpmCheck, dafnyCheck, quintCheck, chromiumCheck, targetChecks, polyglotExtras, worktreesCheck, initialSolverCheck] = await Promise.all([
    checkPnpm(root, targetCtx.hasNodeProject),
    checkDafny(installDafny),
    checkQuint(root, installAll),
    targetCtx.hasWebOwner ? checkChromium(root, installAll) : Promise.resolve(undefined),
    checkTargetToolchains(root),
    checkPolyglotToolchainExtras(root),
    checkWorktrees(root),
    installDafny ? Promise.resolve(undefined) : checkSolver(),
  ]);
  const solverCheck = initialSolverCheck ?? await checkSolver();

  const alchemyCheck = checkAlchemy(root);
  const hookCheck = checkWorktreeHook(root);
  const checks: DoctorCheck[] = [
    nodeCheck,
    pnpmCheck,
    dafnyCheck,
    solverCheck,
    quintCheck,
    ...(chromiumCheck ? [chromiumCheck] : []),
    ...targetChecks,
    ...polyglotExtras,
    checkStack(root),
    checkSkillLinks(root),
    checkManifest(root),
    ...(alchemyCheck ? [alchemyCheck] : []),
    ...(worktreesCheck ? [worktreesCheck] : []),
    ...(hookCheck ? [hookCheck] : []),
  ];
  return { ok: checks.every((c) => c.status !== "fail"), checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = { ok: "✓", warn: "!", fail: "✗" } as const;
  return report.checks.map((c) => `${icon[c.status]} ${c.name.padEnd(10)} ${c.detail}`).join("\n");
}
