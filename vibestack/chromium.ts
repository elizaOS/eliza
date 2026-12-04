import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { lasting } from "./installed.ts";
import { stamp } from "./run.ts";
import { vibestackCommand } from "./skill-links.ts";

type BrowserInstall = "both" | "full" | "shell";

export function hostedCiWorkspace(): string | undefined {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_WORKFLOW_REF, GITHUB_WORKSPACE } = process.env;
  if (GITHUB_ACTIONS === "true" && GITHUB_REPOSITORY && GITHUB_WORKSPACE
    && GITHUB_WORKFLOW_REF?.startsWith(`${GITHUB_REPOSITORY}/.github/workflows/ci.yml@`)) return GITHUB_WORKSPACE;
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

function hostedVerify() {
  const workspace = hostedCiWorkspace();
  const { GITHUB_JOB, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, PLAYWRIGHT_BROWSERS_PATH: browserPath } = process.env;
  if (process.platform !== "linux" || GITHUB_JOB !== "verify" || !workspace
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

const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/**
 * Who runs `install-deps`, the arguments of Playwright's command that installs packages as root and otherwise through
 * sudo: the check, when that needs no password; the check on this terminal, where sudo can ask for one; or the person,
 * with the command named, when sudo can ask no one.
 */
export function depsInstaller(host: { linux: boolean; root: boolean; terminal: boolean; passwordlessSudo: () => boolean }, installDeps: string[]): { by: "check" } | { by: "terminal" } | { by: "person"; command: string } {
  if (!host.linux || host.root || host.passwordlessSudo()) return { by: "check" };
  return host.terminal ? { by: "terminal" } : { by: "person", command: ["sudo", ...installDeps].map(shellWord).join(" ") };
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

/** Installs the Chromium of Vibestack's own Playwright, which explore and `doctor` look for, and the system libraries it fails to launch without. */
export async function installChromium(mode: BrowserInstall, cwd = process.cwd()) {
  const playwright = path.dirname(createRequire(import.meta.url).resolve("playwright/package.json"));
  const cli = path.join(playwright, "cli.js");
  const flags = mode === "full" ? ["--no-shell"] : mode === "shell" ? ["--only-shell"] : [];
  await run(cwd, process.execPath, [cli, "install", "chromium", ...flags]);
  const probe = () => run(cwd, process.execPath, ["--input-type=module", "-e", `
    const { chromium } = await import(process.argv[2]);
    async function check(options) {
      const browser = await chromium.launch({ timeout: 10_000, ...options });
      await browser.close();
    }
    if (process.argv[1] !== "shell") await check({ executablePath: chromium.executablePath() });
    if (process.argv[1] !== "full") await check({});
  `, mode, pathToFileURL(path.join(playwright, "index.mjs")).href]);
  try { await probe(); }
  catch {
    await installDeps(cwd, cli);
    await probe();
  }
}

export async function prepareChromiumShell(): Promise<boolean> {
  const hosted = hostedVerify();
  if (!hosted || hosted.workspace !== process.cwd()) return false;
  await installChromium("shell", hosted.workspace);
  fs.mkdirSync(hosted.directory, { recursive: true, mode: 0o700 });
  return true;
}

function findPlaywrightBrowsersJson(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    let coreEntry: string;
    try {
      coreEntry = createRequire(req.resolve("playwright/package.json")).resolve("playwright-core");
    } catch {
      coreEntry = req.resolve("playwright-core");
    }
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

async function chromiumPath(): Promise<string> {
  const browsersJson = findPlaywrightBrowsersJson();
  if (browsersJson) {
    const rawBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "";
    const resolvedBrowsersPath = rawBrowsersPath && rawBrowsersPath !== "0" ? path.resolve(process.cwd(), rawBrowsersPath) : rawBrowsersPath;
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
    const resolved = (await import("playwright")).chromium.executablePath();
    if (resolved) keep(resolved);
    return resolved;
  }
  return (await import("playwright")).chromium.executablePath();
}

export async function resolveChromiumPath(): Promise<string | undefined> {
  try {
    return await chromiumPath();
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
  const ready = readinessPath(hosted.directory, executable);
  if (!fullReady(ready, executable)) {
    await installChromium("full", hosted.workspace);
    if (!fs.lstatSync(ready, { throwIfNoEntry: false })?.isDirectory()) {
      fs.rmSync(ready, { force: true });
      fs.mkdirSync(ready, { mode: 0o700 });
    }
  }
}
