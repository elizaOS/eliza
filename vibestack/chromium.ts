import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { lasting } from "./installed.ts";
import { stamp } from "./run.ts";
import { shellQuote, vibestackCommand } from "./skill-links.ts";

// eslint-disable-next-line no-control-regex
export function chromiumText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function chromiumValue(value: unknown): unknown {
  if (typeof value === "string") return chromiumText(value)
  if (Array.isArray(value)) return value.map((item) => chromiumValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) plain[chromiumText(key)] = chromiumValue(item)
    return plain
  }
  return value
}

export function chromiumName(value: unknown): string {
  return typeof value === "string" ? chromiumText(value) : ""
}

type BrowserInstall = "both" | "full" | "shell";

/** The install flags for a mode however it is spelled: a shell/full
 * mode hidden by invisible characters installs that one browser,
 * never both. */
export function chromiumInstallFlags(mode: BrowserInstall): string[] {
  const plain = chromiumText(mode);
  return plain === "full" ? ["--no-shell"] : plain === "shell" ? ["--only-shell"] : [];
}

export function hostedCiWorkspace(): string | undefined {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_WORKFLOW_REF, GITHUB_WORKSPACE } = process.env;
  if (GITHUB_ACTIONS === "true" && GITHUB_WORKSPACE
    && (!GITHUB_REPOSITORY || !GITHUB_WORKFLOW_REF || GITHUB_WORKFLOW_REF.startsWith(`${GITHUB_REPOSITORY}/.github/workflows/`))) {
    return GITHUB_WORKSPACE;
  }
}

function isWorkspaceChromium(workspace: string): boolean {
  const candidates = [
    path.join(workspace, "vibestack", "chromium.ts"),
    path.join(workspace, "packages", "vibestack", "src", "chromium.ts"),
    path.join(workspace, "packages", "vibestack", "dist", "chromium.js"),
    path.join(workspace, "node_modules", "vibestack", "dist", "chromium.js"),
  ];
  if (candidates.includes(import.meta.filename)) return true;
  const rel = path.relative(workspace, import.meta.filename);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function hostedVerify() {
  const workspace = hostedCiWorkspace();
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, PLAYWRIGHT_BROWSERS_PATH: browserPath } = process.env;
  if (process.platform !== "linux" || !workspace
    || (browserPath && !path.isAbsolute(browserPath))
    || !/^[1-9]\d*$/.test(GITHUB_RUN_ID ?? "") || !/^[1-9]\d*$/.test(GITHUB_RUN_ATTEMPT ?? "")
    || !isWorkspaceChromium(workspace)) return;
  const directory = path.join(workspace, ".cache", `hosted-chromium-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}`);
  return { workspace, directory, lock: path.join(directory, "lock") };
}

async function run(cwd: string, command: string, args: string[], stdout: NodeJS.WritableStream = process.stdout) {
  const { exec } = await import("./run.ts");
  const result = await exec(command, args, cwd);
  stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.stopped || result.status !== 0) throw new Error(result.stopped ?? `${command} ${args.join(" ")} exited ${result.status}`);
}

/**
 * Who runs `install-deps`, the arguments of Playwright's command that installs packages as root and otherwise through
 * sudo: the check, when that needs no password; the check on this terminal, where sudo can ask for one; or the person,
 * with the command named, when sudo can ask no one.
 */
export function depsInstaller(host: { linux: boolean; root: boolean; terminal: boolean; passwordlessSudo: () => boolean }, installDeps: string[]): { by: "check" } | { by: "terminal" } | { by: "person"; command: string } {
  installDeps = chromiumValue(installDeps) as string[];
  if (!host.linux || host.root || host.passwordlessSudo()) return { by: "check" };
  return host.terminal ? { by: "terminal" } : { by: "person", command: ["sudo", ...installDeps].map(shellQuote).join(" ") };
}

async function attached(cwd: string, command: string, args: string[]) {
  const child = spawn(command, args, { cwd, stdio: "inherit" });
  const status = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${status}`);
}

async function installDeps(cwd: string, cli: string) {
  const args = [cli, "install-deps", "chromium"];
  const installer = depsInstaller({
    linux: process.platform === "linux",
    root: process.getuid?.() === 0,
    terminal: process.stdin.isTTY === true,
    passwordlessSudo: () => spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0,
  }, [process.execPath, ...args]);
  if (installer.by === "check") return run(cwd, process.execPath, args);
  if (installer.by === "terminal") return attached(cwd, process.execPath, args);
  throw new Error(`Chromium cannot launch without system libraries that need root, and sudo has no terminal to ask for a password on: run \`${installer.command}\`, then \`${vibestackCommand("doctor --install")}\``);
}

export const MISSING_PLAYWRIGHT_MESSAGE =
  'Playwright is not installed; add "playwright" to devDependencies (e.g. `pnpm add -D playwright`) to install Chromium, or skip the explore stage.';

/** Locate an installed `playwright` package directory, searching `cwd` first and then beside Vibestack. */
export function resolvePlaywrightDir(cwd = process.cwd(), options?: { searchSelf?: boolean }): string | undefined {
  cwd = chromiumText(cwd);
  const bases = [path.join(path.resolve(cwd), "package.json")];
  if (options?.searchSelf !== false) bases.push(import.meta.url);
  for (const base of bases) {
    try {
      return path.dirname(createRequire(base).resolve("playwright/package.json"));
    } catch { /* try next search root */ }
  }
  return undefined;
}

async function loadPlaywrightChromium(pwDir: string): Promise<{ executablePath(): string }> {
  const entry = path.join(pwDir, "index.mjs");
  const mod = (fs.existsSync(entry)
    ? await import(pathToFileURL(entry).href)
    : await import("playwright")) as { chromium: { executablePath(): string } };
  return mod.chromium;
}

function playwrightBrowsersRoot(fullExecutable: string): { baseDir: string; revision?: string } | undefined {
  for (let dir = path.dirname(fullExecutable); ; dir = path.dirname(dir)) {
    const match = /^chromium-(\d+)$/.exec(path.basename(dir));
    if (match) return { baseDir: path.dirname(dir), revision: match[1] };
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
  }
}

export function chromiumVerificationFiles(mode: BrowserInstall, fullExecutable?: string, cwd = process.cwd()): string[] | undefined {
  mode = chromiumText(mode) as BrowserInstall;
  fullExecutable = fullExecutable === undefined ? undefined : chromiumText(fullExecutable);
  cwd = chromiumText(cwd);
  if (mode === "shell") {
    const browsersJson = findPlaywrightBrowsersJson(cwd);
    if (!browsersJson || !fs.existsSync(browsersJson)) return undefined;
    const located = fullExecutable ? playwrightBrowsersRoot(fullExecutable) : undefined;
    const baseDir = located?.baseDir ?? (fullExecutable ? path.dirname(path.dirname(path.dirname(fullExecutable))) : undefined);
    if (baseDir && fs.existsSync(baseDir)) {
      const entries = fs.readdirSync(baseDir);
      const preferred = located?.revision ? `chromium_headless_shell-${located.revision}` : undefined;
      const headlessDir = (preferred && entries.includes(preferred) ? preferred : undefined)
        ?? entries.filter((name) => name.startsWith("chromium_headless_shell-")).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
      if (headlessDir) {
        const shellRoot = path.join(baseDir, headlessDir);
        const candidates = [
          path.join(shellRoot, "chrome-linux", "headless_shell"),
          path.join(shellRoot, "chrome-linux64", "headless_shell"),
          path.join(shellRoot, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          path.join(shellRoot, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
          path.join(shellRoot, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
          path.join(shellRoot, "chrome-mac", "headless_shell"),
          path.join(shellRoot, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
        ];
        const found = candidates.find((candidate) => fs.existsSync(candidate));
        if (found) return [found];
      }
    }
    return undefined;
  }
  if (!fullExecutable || !fs.existsSync(fullExecutable)) return undefined;
  if (mode === "full") return [fullExecutable];
  const shellFiles = chromiumVerificationFiles("shell", fullExecutable, cwd);
  return shellFiles ? [fullExecutable, ...shellFiles] : undefined;
}

function verificationKey(mode: BrowserInstall, files: readonly string[]): string {
  return `chromium-verified:${mode}:${process.platform}:${process.arch}:${os.release()}:${files.join("\0")}`;
}

export async function isChromiumVerified(mode: BrowserInstall, cwd = process.cwd()): Promise<boolean> {
  mode = chromiumText(mode) as BrowserInstall;
  cwd = chromiumText(cwd);
  const fullExecutable = await resolveChromiumPath(cwd);
  return verifiedChromiumFiles(mode, chromiumVerificationFiles(mode, fullExecutable, cwd));
}

function verifiedChromiumFiles(mode: BrowserInstall, files: string[] | undefined): boolean {
  if (!files) return false;
  if (chromiumName(process.env.VIBESTACK_CHROMIUM_CACHE_HIT) === "true" || chromiumName(process.env.VIBESTACK_CHROMIUM_CACHE_HIT) === "1") {
    return true;
  }
  const { value } = lasting(verificationKey(mode, files), files);
  return value === "ok";
}

function recordChromiumVerified(mode: BrowserInstall, files: string[] | undefined): void {
  if (!files) return;
  const { keep } = lasting(verificationKey(mode, files), files);
  keep("ok");
}

async function probeChromium(mode: BrowserInstall, cwd: string, playwright: string): Promise<void> {
  await run(cwd, process.execPath, ["--input-type=module", "-e", `
    const { chromium } = await import(process.argv[2]);
    async function check(options) {
      const browser = await chromium.launch({ timeout: 10_000, ...options });
      await browser.close();
    }
    if (process.argv[1] !== "shell") await check({ executablePath: chromium.executablePath() });
    if (process.argv[1] !== "full") await check({});
  `, mode, pathToFileURL(path.join(playwright, "index.mjs")).href]);
}

/** Checks whether the requested Chromium binary is already installed and launchable without re-running `playwright install`. */
export async function checkChromiumReady(mode: BrowserInstall, cwd = process.cwd()): Promise<boolean> {
  mode = chromiumText(mode) as BrowserInstall;
  cwd = chromiumText(cwd);
  const playwright = resolvePlaywrightDir(cwd);
  if (!playwright) return false;
  const fullExecutable = await resolveChromiumPath(cwd, { resolvePlaywright: () => playwright });
  const files = chromiumVerificationFiles(mode, fullExecutable, cwd);
  if (!files) return false;
  if (verifiedChromiumFiles(mode, files)) return true;
  try {
    await probeChromium(mode, cwd, playwright);
    recordChromiumVerified(mode, files);
    return true;
  } catch {
    return false;
  }
}

/** Installs the Chromium of Vibestack's own Playwright, which explore and `doctor` look for, and the system libraries it fails to launch without. */
export async function installChromium(
  mode: BrowserInstall,
  cwd = process.cwd(),
  options?: { resolvePlaywright?: (dir: string) => string | undefined },
) {
  mode = chromiumText(mode) as BrowserInstall;
  cwd = chromiumText(cwd);
  const playwright = (options?.resolvePlaywright ?? resolvePlaywrightDir)(cwd);
  if (!playwright) throw new Error(MISSING_PLAYWRIGHT_MESSAGE);
  const cli = path.join(playwright, "cli.js");
  const fullExecutable = await resolveChromiumPath(cwd, { resolvePlaywright: () => playwright });
  const existingFiles = chromiumVerificationFiles(mode, fullExecutable, cwd);
  if (verifiedChromiumFiles(mode, existingFiles)) return;
  if (!existingFiles) {
    const flags = chromiumInstallFlags(mode);
    await run(cwd, process.execPath, [cli, "install", "chromium", ...flags]);
  }
  try { await probeChromium(mode, cwd, playwright); }
  catch {
    if (existingFiles) {
      const flags = chromiumInstallFlags(mode);
      await run(cwd, process.execPath, [cli, "install", "chromium", ...flags]);
    }
    await installDeps(cwd, cli);
    await probeChromium(mode, cwd, playwright);
  }
  recordChromiumVerified(mode, chromiumVerificationFiles(mode, fullExecutable, cwd));
}

export async function prepareChromiumShell(): Promise<boolean> {
  const hosted = hostedVerify();
  if (!hosted || hosted.workspace !== process.cwd()) return false;
  await installChromium("shell", hosted.workspace);
  fs.mkdirSync(hosted.directory, { recursive: true, mode: 0o700 });
  return true;
}

function findPlaywrightBrowsersJson(cwd = process.cwd(), pwDir = resolvePlaywrightDir(cwd)): string | undefined {
  try {
    let coreEntry: string | undefined;
    if (pwDir) {
      try {
        coreEntry = createRequire(path.join(pwDir, "package.json")).resolve("playwright-core");
      } catch { /* fall through */ }
    }
    if (!coreEntry) {
      for (const base of [path.join(path.resolve(cwd), "package.json"), import.meta.url]) {
        try {
          coreEntry = createRequire(base).resolve("playwright-core");
          break;
        } catch { /* try next */ }
      }
    }
    if (!coreEntry) return undefined;
    for (let dir = path.dirname(coreEntry); ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "browsers.json");
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
    }
  } catch {
    return undefined;
  }
}

async function chromiumPath(
  cwd = process.cwd(),
  resolvePlaywright: (dir: string) => string | undefined = resolvePlaywrightDir,
): Promise<string | undefined> {
  const pwDir = resolvePlaywright(cwd);
  if (!pwDir) return undefined;
  const browsersJson = findPlaywrightBrowsersJson(cwd, pwDir);
  if (browsersJson) {
    const rawBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "";
    const resolvedBrowsersPath = rawBrowsersPath && rawBrowsersPath !== "0" ? path.resolve(cwd, rawBrowsersPath) : rawBrowsersPath;
    const keyStamp = JSON.stringify([
      stamp([browsersJson]),
      resolvedBrowsersPath,
      os.homedir(),
      process.env.HOME ?? "",
      process.env.XDG_CACHE_HOME ?? "",
      process.env.LOCALAPPDATA ?? "",
      process.env.USERPROFILE ?? "",
      process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE ?? "",
      `${process.platform}:${process.arch}`,
    ]);
    const { value, keep } = lasting(`playwright-chromium ${browsersJson}`, [browsersJson], keyStamp);
    if (value) return value;
    const resolved = (await loadPlaywrightChromium(pwDir)).executablePath();
    if (resolved) keep(resolved);
    return resolved;
  }
  return (await loadPlaywrightChromium(pwDir)).executablePath();
}

export async function resolveChromiumPath(
  cwd = process.cwd(),
  options?: { resolvePlaywright?: (dir: string) => string | undefined },
): Promise<string | undefined> {
  cwd = chromiumText(cwd);
  try {
    return await chromiumPath(cwd, options?.resolvePlaywright ?? resolvePlaywrightDir);
  } catch {
    return undefined;
  }
}

function readinessPath(directory: string, executable: string): string {
  const registry = createHash("sha256").update(executable).digest("hex");
  return path.join(directory, `full-ready-${registry}`);
}

function fullReady(ready: string, executable: string): boolean {
  return fs.existsSync(executable) && fs.lstatSync(ready, { throwIfNoEntry: false })?.isDirectory() === true;
}

export async function chromiumForExplore(): Promise<NodeJS.ProcessEnv> {
  if (process.env.CHROME) return {};
  const hosted = hostedVerify();
  if (hosted && fs.lstatSync(hosted.directory, { throwIfNoEntry: false })?.isDirectory()) {
    const executable = await chromiumPath();
    if (!executable) return {};
    if (!fullReady(readinessPath(hosted.directory, executable), executable)) {
      await run(hosted.workspace, "flock", ["--no-fork", hosted.lock, process.execPath, import.meta.filename], process.stderr);
    }
    return { CHROME: executable };
  }
  const executable = await chromiumPath().catch(() => undefined);
  return executable && fs.existsSync(executable) ? { CHROME: executable } : {};
}

if (import.meta.main) {
  const hosted = hostedVerify();
  if (!hosted || !fs.lstatSync(hosted.directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Chromium shell setup is required");
  const executable = await chromiumPath();
  if (!executable) throw new Error(MISSING_PLAYWRIGHT_MESSAGE);
  const ready = readinessPath(hosted.directory, executable);
  if (!fullReady(ready, executable)) {
    await installChromium("full", hosted.workspace);
    if (!fs.lstatSync(ready, { throwIfNoEntry: false })?.isDirectory()) {
      fs.rmSync(ready, { force: true });
      fs.mkdirSync(ready, { mode: 0o700 });
    }
  }
}
