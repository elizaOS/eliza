import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installChromium, resolveChromiumPath } from "./chromium.ts";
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
export async function installQuintEvaluator({ version, file }: Pick<PinnedEvaluator, "version" | "file">, download: typeof fetch = fetch): Promise<void> {
  const asset = QUINT_EVALUATOR_ASSETS[`${process.platform}:${process.arch}`];
  if (!asset) throw new Error(`Quint publishes no evaluator for ${process.platform} ${process.arch}`);
  const url = `${QUINT_RELEASES}/evaluator/${version}/${asset}`;
  const target = path.dirname(file);
  console.log(`downloading Quint's evaluator ${version}, which simulation runs, from ${url} into ${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(target), ".evaluator-install-"));
  try {
    const response = await download(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`failed to download ${url}: HTTP ${response.status}`);
    const archive = path.join(staging, asset);
    const extracted = path.join(staging, "out");
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    fs.mkdirSync(extracted);
    const unpack = asset.endsWith(".zip")
      ? await exec("powershell", ["-NoProfile", "-Command", `Expand-Archive -Path ${psSingleQuote(archive)} -DestinationPath ${psSingleQuote(extracted)} -Force`], staging)
      : await exec("tar", ["-xzf", archive, "-C", extracted], staging);
    if (unpack.status !== 0 || unpack.stopped) throw new Error(`failed to extract ${asset}: ${unpack.stderr || unpack.stdout || unpack.stopped}`);
    const binary = path.join(extracted, path.basename(file));
    if (!fs.existsSync(binary)) throw new Error(`${asset} did not contain ${path.basename(file)}`);
    if (process.platform !== "win32") fs.chmodSync(binary, 0o755);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(extracted, target);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function checkPnpm(root: string): Promise<DoctorCheck> {
  const pnpm = onPath("pnpm");
  if (!pnpm) return { name: "pnpm", status: "fail", detail: "pnpm not found on PATH" };
  const res = await exec(pnpm, ["--version"], root).catch(() => undefined);
  if (!res || res.status !== 0) return { name: "pnpm", status: "fail", detail: `pnpm at ${pnpm} failed to run` };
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
    if (install && !dafny.startsWith(cachedDir + path.sep)) {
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
  const exe = await resolveChromiumPath();
  if (exe === undefined) {
    return { name: "chromium", status: "warn", detail: "Playwright not installed (optional unless running browser tests/explore)" };
  }
  if (install) {
    try {
      await installChromium("both", root);
    } catch (error) {
      return { name: "chromium", status: "fail", detail: `install failed: ${(error as Error).message}` };
    }
  }
  if (exe && fs.existsSync(exe)) return { name: "chromium", status: "ok", detail: exe };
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
    for (const [rel, expectedHash] of Object.entries(parsed.files)) {
      const full = path.join(root, rel);
      if (!fs.existsSync(full)) {
        missing.push(rel);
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
  const hasProfile = fs.existsSync(profilePath);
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

export async function doctor(root: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeCheck: DoctorCheck = nodeMajor >= MIN_NODE
    ? { name: "node", status: "ok", detail: `v${process.versions.node} (${process.execPath})` }
    : { name: "node", status: "fail", detail: `v${process.versions.node} found; requires Node >=${MIN_NODE}` };

  const install = options.install ?? "none";
  const installDafny = install !== "none";
  const installAll = install === "all";
  const [pnpmCheck, dafnyCheck, quintCheck, chromiumCheck, worktreesCheck, initialSolverCheck] = await Promise.all([
    checkPnpm(root),
    checkDafny(installDafny),
    checkQuint(root, installAll),
    checkChromium(root, installAll),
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
    chromiumCheck,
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
