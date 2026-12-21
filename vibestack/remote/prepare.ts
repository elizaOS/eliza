// Everything between "the worktree is at the laptop's state" and "the command
// may start": the pinned Node, provision and the setup steps, each skipped by
// what it holds rather than by when it last ran, then what the worktree needs
// running since the box booted. Runs on the box.
//
//   ~/.vibestack/node-<version>/          one directory per exact Node version
//   ~/.vibestack/state/<key>/setup.json   the setup steps done in this worktree
//   ~/.vibestack/state/<key>/started      the boot and start commands this worktree last ran
//   ~/.vibestack/state/<key>/provisioned  the boot this worktree last ran provision on, or heard it was up to date
//   <depot>/provisioned/<repoKey>.json    what provision left on this box
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { depotPaths, type Depot } from "./depot.ts";
import { withLock, writeAtomically } from "./lock.ts";
import { pnpmSubcommand } from "./project.ts";
import { expandInclude } from "./tree.ts";
import type { RunRequest } from "./wire.ts";

const HOME = os.homedir();
const ROOT = path.join(HOME, ".vibestack");
const NODE_VERSION = /^\d+\.\d+\.\d+$/;
const YOUNG_S = 15 * 60;
const RETRIES = 3;
const RETRY_MS = 20_000;
/** Lockfile digests a provision record remembers, so worktrees on different lockfiles do not reprovision each other. */
const PROVISION_LOCKS = 32;
const LOCKFILE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;
/** Besides the lockfiles, what decides what an install installs: manifests, workspace and registry settings, hooks and patches. */
const INSTALL_INPUT = /(?:^|\/)(?:package\.json5?|package\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.c?m?js|\.yarnrc(?:\.yml)?)$|(?:^|\/)patches\//;
const BOOTSTRAP = path.join(import.meta.dirname, "bootstrap.sh");
const RESTORE_WAIT_MS = 10 * 60_000;
const RESTORE_POLL_MS = 3_000;
const RESTORE_SAY_MS = 60_000;
/** Questions to boat in a row that may go unanswered (several runs asking at once) before the restore wait gives up asking. */
const RESTORE_UNANSWERED = 3;
const RESTORE_ASK_AGAIN_MS = 1_000;

const digest = (...parts: readonly string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const envNonNeg = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export interface SetupStep { readonly command: string; readonly inputs: string }

/** What was run in a worktree, in order. A step is done when its command and the inputs digest both match. */
export interface SetupRecord {
  /** Digest of the Node version and the store directory: a change reruns every step. */
  readonly epoch: string;
  readonly steps: readonly SetupStep[];
}

/** What provision left on this box: its commands, the lockfiles and provision inputs it ran against (newest first), and the tool homes it saw afterwards. */
export interface ProvisionRecord {
  readonly commands: string;
  readonly locks: readonly string[];
  readonly tools: readonly string[];
  readonly at: string;
}

/** Pure. Keeps the longest prefix of `recorded` that equals `wanted` step for step, when the epoch matches and node_modules exists; the rest run in order. */
export function planSetup(recorded: SetupRecord | null, wanted: SetupRecord, installed: boolean): { readonly keep: number; readonly run: readonly SetupStep[] } {
  let keep = 0;
  if (recorded && installed && recorded.epoch === wanted.epoch) {
    const same = (i: number) => recorded.steps[i]?.command === wanted.steps[i]!.command && recorded.steps[i]?.inputs === wanted.steps[i]!.inputs;
    while (keep < wanted.steps.length && same(keep)) keep++;
  }
  return { keep, run: wanted.steps.slice(keep) };
}

/** A tool directory a provision record keeps: not a hidden one a tool makes and prunes itself (`programs/.corrupt-*`), nor the package database's size and time an older record holds. */
const isToolDir = (tool: string) => !tool.startsWith("dpkg ") && !path.basename(tool).startsWith(".");

/**
 * Pure. Provision runs when its commands changed, when it never ran against
 * these lockfiles and provision inputs (its commands read node_modules and
 * vendored source: Playwright's browser, the Quint evaluator's version, the
 * Dafny a vendored doctor.ts names), or when a tool home lost something it held.
 * An apt upgrade, another repository's provision included, is none of these.
 */
export function provisionDue(record: ProvisionRecord | null, commands: string, locks: string, tools: readonly string[]): boolean {
  if (!record || record.commands !== commands || !record.locks.includes(locks)) return true;
  const now = new Set(tools);
  return record.tools.some((tool) => isToolDir(tool) && !now.has(tool));
}

/**
 * The directories, two levels deep, of ms-playwright and vibestack in the
 * commands' `cache` home and of ~/.quint, hidden ones apart. Directories only:
 * the files beside them are caches their tools prune. Directory metadata only,
 * so a disk that is still hydrating is never asked for file contents.
 */
export function toolFingerprint(cache: string, home = HOME): string[] {
  const dirs = (dir: string) => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).filter(isToolDir); } catch { return []; }
  };
  const homes = [path.join(cache, "ms-playwright"), path.join(cache, "vibestack"), path.join(home, ".quint")];
  return homes.flatMap((base) => dirs(base).flatMap((dir) => [dir, ...dirs(dir)])).sort();
}

function readJson<T>(file: string, parse: (value: Record<string, unknown>) => T | null): T | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? parse(value as Record<string, unknown>) : null;
  } catch { return null; }
}

const parseSetup = (value: Record<string, unknown>): SetupRecord | null =>
  typeof value.epoch === "string" && Array.isArray(value.steps) && value.steps.every((step: unknown) => typeof step === "object" && step !== null && typeof (step as SetupStep).command === "string" && typeof (step as SetupStep).inputs === "string")
    ? { epoch: value.epoch, steps: value.steps as SetupStep[] } : null;

const parseProvision = (value: Record<string, unknown>): ProvisionRecord | null =>
  typeof value.commands === "string" && isStrings(value.locks) && isStrings(value.tools) && typeof value.at === "string"
    ? { commands: value.commands, locks: value.locks, tools: value.tools, at: value.at } : null;

const writeJson = (file: string, value: unknown) => writeAtomically(file, JSON.stringify(value));

const run = (command: string, args: readonly string[], env?: NodeJS.ProcessEnv, timeout = 10 * 60_000) => new Promise<{ ok: boolean; stdout: string; stderr: string; missing: boolean }>((resolve) => {
  execFile(command, args, { env, timeout, maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ ok: !error, stdout, stderr, missing: code === "ENOENT" || code === 126 || code === 127 });
  });
});

/**
 * The bin directory of the exact Node `version`: ~/.vibestack/node-<version>,
 * installed with pnpm by bootstrap.sh when the box lacks it, or the agent's own
 * Node when it is that version. Versions live side by side, so two
 * repositories never reinstall each other's Node.
 */
export async function ensureNode(version: string): Promise<string> {
  if (!NODE_VERSION.test(version)) throw new Error(`invalid node version ${version}`);
  const dir = path.join(ROOT, `node-${version}`);
  const bin = path.join(dir, "bin");
  const installed = () => ["node", "pnpm"].every((tool) => fs.existsSync(path.join(bin, tool)));
  if (installed()) return bin;
  if (process.versions.node === version) return path.dirname(process.execPath);
  await withLock(path.join(ROOT, `node-${version}.lock`), async () => {
    if (installed()) return;
    const done = await run("bash", [BOOTSTRAP, "node", `v${version}`, dir]);
    if (!done.ok) throw new Error(`could not install node ${version}: ${done.stderr.trim().split("\n").at(-1) ?? ""}`);
  });
  return bin;
}

function uptimeSeconds(): number | null {
  try { return Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]); } catch { return null; }
}

/**
 * What `<cli> info self --json` says of this box's disk: whether boat is still copying it in and how far it is, done
 * when its answer says nothing of that (a box not made from a snapshot, an older boat) or it cannot ask (no such
 * command), and null when it did not answer. `known`: the answer this process got from boat moments ago, if any, asked instead.
 */
async function restoring(cli = "boat", known: string | null = null): Promise<{ readonly done: boolean; readonly percent: number | null } | null> {
  const info = known !== null ? { ok: true, stdout: known, missing: false } : await run(cli, ["info", "self", "--json"], { ...process.env, BOAT_NO_UPDATE: "1" }, 30_000);
  if (!info.ok) return info.missing ? { done: true, percent: null } : null;
  try {
    const { sandbox } = JSON.parse(info.stdout) as { sandbox?: { hydrated?: unknown; hydration?: { percent?: unknown } | null } };
    if (typeof sandbox?.hydrated !== "boolean") return { done: true, percent: null };
    return { done: sandbox.hydrated, percent: typeof sandbox.hydration?.percent === "number" ? Math.floor(sandbox.hydration.percent) : null };
  } catch { return { done: true, percent: null }; }
}

/**
 * Waits until boat has finished copying a resumed box's disk in. Until then
 * tool homes, the depot and the worktree are there in part: provision would
 * install again what is on its way, and a check would see its tools replaced
 * under it. Asked through the CLI that keeps the box on, on every run: a
 * resume can keep the boot while the disk is copied in again. Says so each
 * minute it waits; gives up after `waitMs`, when `stop` resolves, when the CLI
 * cannot say, or when it leaves `RESTORE_UNANSWERED` questions in a row unanswered.
 */
export async function restored(
  want: { readonly cli: string; readonly say: (text: string) => void; readonly stop: Promise<unknown>; readonly known?: string | null },
  waitMs = RESTORE_WAIT_MS, pollMs = RESTORE_POLL_MS,
): Promise<void> {
  let stopped = false;
  void want.stop.then(() => { stopped = true; });
  const began = Date.now();
  let known = want.known ?? null;
  let unanswered = 0;
  for (let saidAt = -Infinity; !stopped; await Promise.race([sleep(unanswered ? Math.min(pollMs, RESTORE_ASK_AGAIN_MS) : pollMs), want.stop])) {
    const disk = await restoring(want.cli, known);
    known = null;
    if (!disk) { if (++unanswered >= RESTORE_UNANSWERED) return; continue; }
    unanswered = 0;
    if (disk.done) return;
    if (Date.now() - began >= waitMs) {
      want.say(`[remote] the box's disk is still restoring after ${Math.round(waitMs / 60_000)} minutes; starting anyway\n`);
      return;
    }
    if (Date.now() - saidAt >= RESTORE_SAY_MS) {
      want.say(`[remote] the box's disk is still restoring${disk.percent === null ? "" : ` (${disk.percent}%)`}; waiting for it\n`);
      saidAt = Date.now();
    }
  }
}

/**
 * Digests of names and contents, files inside submodules included: `setup` of the setup inputs, `install` of the
 * ones among them that decide what a package install installs, and `provision` of the lockfiles among them and of
 * the provision inputs, which decide what provision installs.
 */
function inputDigests(worktree: string, setupInputs: readonly string[], provisionInputs: readonly string[]): { readonly setup: string; readonly install: string; readonly provision: string } {
  const setup = createHash("sha256");
  const install = createHash("sha256");
  const provision = createHash("sha256");
  const add = (hash: ReturnType<typeof createHash>, file: string, body: Buffer) => hash.update(file).update("\0").update(body).update("\0");
  const among = (file: string, globs: readonly string[]) => globs.some((glob) => path.matchesGlob(file, glob));
  for (const file of expandInclude(worktree, [...setupInputs, ...provisionInputs], { submodules: true })) {
    const body = fs.readFileSync(path.join(worktree, file));
    if (among(file, setupInputs)) add(setup, file, body);
    if ((LOCKFILE.test(file) || INSTALL_INPUT.test(file)) && among(file, setupInputs)) add(install, file, body);
    if ((LOCKFILE.test(file) && among(file, setupInputs)) || among(file, provisionInputs)) add(provision, file, body);
  }
  return { setup: setup.digest("hex").slice(0, 24), install: install.digest("hex").slice(0, 24), provision: provision.digest("hex").slice(0, 24) };
}

/**
 * A setup step that only installs packages (`pnpm --dir tools install --frozen-lockfile`). Followed by a step that
 * does more, it runs again when what it installs changes, not on every edit of a setup input: the steps after it
 * answer for the rest, so what an install's lifecycle scripts make from other inputs belongs in such a step.
 */
function installsPackages(command: string): boolean {
  if (/[;&|<>`$()]/.test(command)) return false;
  const [tool, ...args] = command.trim().split(/\s+/);
  if (tool === "pnpm") return ["install", "i"].includes(pnpmSubcommand(args).name ?? "");
  return (tool === "npm" && ["ci", "install", "i"].includes(args[0] ?? "")) || (tool === "yarn" && (args.length === 0 || args[0] === "install"));
}

/** The first positional argument past a tool's own options; `--prefix tools` and `--prefix=tools` alike name no subcommand. */
const positionalOf = (args: readonly string[]): string | null => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--prefix" || arg === "--cwd" || arg === "-C" || arg === "--dir") i++;
    else if (!arg.startsWith("-")) return arg;
  }
  return null;
};

/** Whether `argv` only installs packages, however its tool's options are spelled before the subcommand; a bare `yarn` installs. */
export function isInstall(argv: readonly string[]): boolean {
  const tool = argv[0] ?? "";
  if (tool === "pnpm") return ["install", "i", "add", "remove", "rm", "update", "up"].includes(pnpmSubcommand(argv.slice(1)).name ?? "");
  if (tool !== "npm" && tool !== "yarn") return false;
  const name = positionalOf(argv.slice(1));
  return name === null ? tool === "yarn" : ["install", "i", "ci", "add", "remove", "rm", "update", "up"].includes(name);
}

export type PreparePhase = "setup" | "provision" | "start";
/** The command list that stopped a run before its command, and its exit code. */
export interface PrepareFailure { readonly phase: PreparePhase; readonly command: string; readonly code: number }

export interface PrepareWant {
  readonly run: RunRequest;
  readonly worktree: string;
  /** ~/.vibestack/state/<key>: the worktree's lock, setup record and start mark. */
  readonly stateDir: string;
  readonly depot: Depot;
  /** This boot of the box: what the start commands are due once per. */
  readonly boot: string;
  /** Runs one setup, provision or start command in the worktree; resolves with its exit code. */
  readonly shell: (command: string) => Promise<number>;
  readonly phase: (phase: PreparePhase, detail: string) => void;
  readonly say: (text: string) => void;
  readonly stopped: () => boolean;
  readonly whenStopped?: Promise<unknown>;
  /** Resolves once the box's disk is restored (or cannot be asked); a step that failed on a young box waits for it before trying again. */
  readonly restored?: () => Promise<void>;
  /** Optional clock override returning box uptime in seconds; defaults to `/proc/uptime`. */
  readonly uptime?: () => number | null;
}

/**
 * The setup steps not yet done, then provision, then the start commands,
 * under the worktree's lock, with provision's own lock inside it. Provision
 * never goes before a setup step that is still to run: its commands need what
 * setup installs, and a run that stopped mid-setup must not leave every later
 * run failing in provision. The inputs are read inside the lock, so a run
 * that waited for another's setup records the files that are there now. An
 * install command is its own setup: nothing runs before it but the setup of a
 * node_modules another Node or store made, which pnpm replaces only when told
 * it has no terminal. Resolves with the first command list that failed, or null.
 */
export async function prepare(want: PrepareWant): Promise<PrepareFailure | null> {
  const { run: request, worktree, stateDir, depot } = want;
  const { needs } = request;
  const file = path.join(stateDir, "setup.json");
  const paths = depotPaths(depot, request.repoKey);
  return withLock(path.join(stateDir, "lock"), async () => {
    await withLock(paths.storeLock, () => undefined);
    const digests = inputDigests(worktree, needs.setupInputs, needs.provisionInputs);
    const later = (i: number) => needs.setup.slice(i + 1).some((command) => !installsPackages(command));
    const steps = needs.setup.map((command, i) => ({ command, inputs: installsPackages(command) && later(i) ? digests.install : digests.setup }));
    const wanted: SetupRecord = { epoch: digest(needs.node, paths.store), steps };
    const installed = fs.existsSync(path.join(worktree, "node_modules")) || !fs.existsSync(path.join(worktree, "package.json"));
    const recorded = readJson(file, parseSetup);
    const plan = planSetup(recorded, wanted, installed);
    const setUp = async (): Promise<PrepareFailure | null> => {
      if (plan.run.length) writeJson(file, { epoch: wanted.epoch, steps: wanted.steps.slice(0, plan.keep) } satisfies SetupRecord);
      for (const [i, step] of plan.run.entries()) {
        want.phase("setup", step.command);
        const code = await want.shell(step.command);
        if (code !== 0) return { phase: "setup", command: step.command, code };
        writeJson(file, { epoch: wanted.epoch, steps: wanted.steps.slice(0, plan.keep + i + 1) } satisfies SetupRecord);
      }
      return null;
    };
    if (isInstall(request.argv)) return installed && recorded?.epoch !== wanted.epoch ? setUp() : null;
    return await setUp() ?? await provisionIfDue(want, digests.provision) ?? startIfDue(want);
  });
}

/**
 * Provision when it is due. When it is not, the worktree's first run on each
 * boot hears so once, and, with no start commands, that provision does not
 * run again after a restart: what it used to start on every boot is not running.
 */
async function provisionIfDue(want: PrepareWant, inputs: string): Promise<PrepareFailure | null> {
  const { provision, start } = want.run.needs;
  if (!provision.length) return null;
  const { provisioned: file, cache } = depotPaths(want.depot, want.run.repoKey);
  const commands = digest(...provision);
  const heard = path.join(want.stateDir, "provisioned");
  const mark = `boot ${want.boot}`;
  return withLock(path.join(path.dirname(file), "lock"), async () => {
    const recorded = readJson(file, parseProvision);
    if (provisionDue(recorded, commands, inputs, toolFingerprint(cache))) {
      for (const command of provision) {
        want.phase("provision", command);
        const code = await patiently(want, "provision", command);
        if (code !== 0) return { phase: "provision", command, code };
      }
      const earlier = recorded?.commands === commands ? recorded.locks.filter((seen) => seen !== inputs) : [];
      writeJson(file, { commands, locks: [inputs, ...earlier].slice(0, PROVISION_LOCKS), tools: toolFingerprint(cache), at: new Date().toISOString() } satisfies ProvisionRecord);
    } else if (fs.readFileSync(heard, { encoding: "utf8", flag: "a+" }) !== mark) {
      want.phase("provision", start.length ? "up to date" : "up to date; it does not run again after a restart, so what must (a database, a daemon) belongs in remote.start");
    }
    fs.writeFileSync(heard, mark);
    return null;
  });
}

/** The start commands, when this worktree has not run exactly them since the box booted: what they started does not outlive a stop. */
async function startIfDue(want: PrepareWant): Promise<PrepareFailure | null> {
  const { start } = want.run.needs;
  if (!start.length) return null;
  const file = path.join(want.stateDir, "started");
  const mark = digest(want.boot, ...start);
  if (fs.readFileSync(file, { encoding: "utf8", flag: "a+" }) === mark) return null;
  for (const command of start) {
    want.phase("start", command);
    const code = await patiently(want, "start", command);
    if (code !== 0) return { phase: "start", command, code };
  }
  fs.writeFileSync(file, mark);
  return null;
}

/** A provision or start command that fails on a box up for under 15 minutes is retried up to 3 times 20 s apart: that disk is slow, not broken. */
async function patiently(want: PrepareWant, what: "provision" | "start", command: string): Promise<number> {
  const youngS = envNonNeg("VS_YOUNG_S", YOUNG_S);
  const retryMs = envNonNeg("VS_PREPARE_RETRY_MS", RETRY_MS);
  for (let retry = 0; ; retry++) {
    const code = await want.shell(command);
    if (code === 0 || retry === RETRIES || want.stopped()) return code;
    const uptime = want.uptime ? want.uptime() : uptimeSeconds();
    if (uptime === null || uptime >= youngS) return code;
    want.say(`[remote] ${what} step failed with exit ${code} while the box started minutes ago; retrying once its disk is restored and ${retryMs / 1000}s have passed\n`);
    const wait = Promise.all([want.restored?.(), sleep(retryMs)]);
    await (want.whenStopped ? Promise.race([wait, want.whenStopped]) : wait);
    if (want.stopped()) return code;
  }
}
