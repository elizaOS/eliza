// Everything between "the worktree is at the laptop's state" and "the command
// may start": the pinned Node, provision and the setup steps, each skipped by
// what it holds rather than by when it last ran, then what the worktree needs
// running since the box booted. Runs on the box.
//
//   ~/.vibestack/node-<version>/          one directory per exact Node version
//   ~/.vibestack/state/<key>/setup.json   the setup steps done in this worktree
//   ~/.vibestack/state/<key>/started      the boot and start commands this worktree last ran
//   <depot>/provisioned/<repoKey>.json    what provision left on this box
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { depotPaths, type Depot } from "./depot.ts";
import { withLock } from "./lock.ts";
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
const BOOTSTRAP = path.join(import.meta.dirname, "bootstrap.sh");
const TOOL_HOMES = [".cache/ms-playwright", ".cache/vibestack", ".quint"];
const DPKG_STATUS = "/var/lib/dpkg/status";

const digest = (...parts: readonly string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export interface SetupStep { readonly command: string; readonly inputs: string }

/** What was run in a worktree, in order. A step is done when its command and the inputs digest both match. */
export interface SetupRecord {
  /** Digest of the Node version and the store directory: a change reruns every step. */
  readonly epoch: string;
  readonly steps: readonly SetupStep[];
}

/** What provision left on this box: its commands, the lockfiles it ran against (newest first), and the tool homes it saw afterwards. */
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

/**
 * Pure. Provision runs when its commands changed, when it never ran against
 * these lockfiles (its commands read node_modules: Playwright's browser, the
 * Quint evaluator's version), or when a tool home lost something it held.
 */
export function provisionDue(record: ProvisionRecord | null, commands: string, locks: string, tools: readonly string[]): boolean {
  if (!record || record.commands !== commands || !record.locks.includes(locks)) return true;
  const now = new Set(tools);
  return record.tools.some((tool) => !now.has(tool));
}

/**
 * The directories, two levels deep, of ~/.cache/ms-playwright, ~/.cache/vibestack
 * and ~/.quint, plus the size and mtime of the dpkg status file. Directories
 * only: the files beside them are caches their tools prune. Directory metadata
 * only, so a disk that is still hydrating is never asked for file contents.
 */
export function toolFingerprint(home = HOME): string[] {
  const dirs = (dir: string) => {
    try { return fs.readdirSync(path.join(home, dir), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `${dir}/${entry.name}`); } catch { return []; }
  };
  const tools = TOOL_HOMES.flatMap((base) => dirs(base).flatMap((dir) => [dir, ...dirs(dir)]));
  const dpkg = fs.statSync(DPKG_STATUS, { throwIfNoEntry: false });
  return [...tools, ...(dpkg ? [`dpkg ${dpkg.size} ${dpkg.mtimeMs}`] : [])].sort();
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

const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(value));
  fs.renameSync(`${file}.${process.pid}`, file);
};

const run = (command: string, args: readonly string[], env?: NodeJS.ProcessEnv) => new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
  execFile(command, args, { env, timeout: 10 * 60_000, maxBuffer: 1 << 24 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr }));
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

/** Whether boat is still copying this box's disk in; any failure to ask counts as no. */
async function hydrating(): Promise<boolean> {
  const info = await run("boat", ["info", "self", "--json"], { ...process.env, BOAT_NO_UPDATE: "1" });
  if (!info.ok) return false;
  try { return (JSON.parse(info.stdout) as { sandbox?: { hydrated?: unknown } }).sandbox?.hydrated === false; } catch { return false; }
}

/** Digests of the setup inputs' names and contents, files inside submodules included: of all of them, and of the lockfiles alone. */
function inputDigests(worktree: string, globs: readonly string[]): { readonly all: string; readonly locks: string } {
  const all = createHash("sha256");
  const locks = createHash("sha256");
  for (const file of expandInclude(worktree, globs, { submodules: true })) {
    const body = fs.readFileSync(path.join(worktree, file));
    for (const hash of LOCKFILE.test(file) ? [all, locks] : [all]) hash.update(file).update("\0").update(body).update("\0");
  }
  return { all: all.digest("hex").slice(0, 24), locks: locks.digest("hex").slice(0, 24) };
}

const isInstall = (argv: readonly string[]) => /^(?:pnpm|npm|yarn)$/.test(argv[0] ?? "") && ["install", "i", "add", "remove", "rm", "update", "up"].includes(argv[1] ?? "");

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
  readonly phase: (phase: "setup" | "provision" | "start", detail: string) => void;
  readonly say: (text: string) => void;
  readonly stopped: () => boolean;
}

/**
 * Provision, the setup steps not yet done and the start commands, under the
 * worktree's lock, with provision's own lock inside it. Provision goes first
 * when node_modules already holds what the first setup step made of these
 * inputs, so setup's Turbo hashes see the tools later runs see; otherwise it
 * needs setup's node_modules and goes after. An install command is its own
 * setup: nothing runs before it but the setup of a node_modules another Node
 * or store made, which pnpm replaces only when told it has no terminal.
 * Resolves with the first failing exit code, or 0.
 */
export async function prepare(want: PrepareWant): Promise<number> {
  const { run: request, worktree, stateDir, depot } = want;
  const { needs } = request;
  const digests = inputDigests(worktree, needs.setupInputs);
  const file = path.join(stateDir, "setup.json");
  const wanted: SetupRecord = { epoch: digest(needs.node, depotPaths(depot, request.repoKey).store), steps: needs.setup.map((command) => ({ command, inputs: digests.all })) };
  return withLock(path.join(stateDir, "lock"), async () => {
    const installed = fs.existsSync(path.join(worktree, "node_modules")) || !fs.existsSync(path.join(worktree, "package.json"));
    const recorded = readJson(file, parseSetup);
    const plan = planSetup(recorded, wanted, installed);
    const setUp = async (): Promise<number> => {
      if (plan.run.length) writeJson(file, { epoch: wanted.epoch, steps: wanted.steps.slice(0, plan.keep) } satisfies SetupRecord);
      for (const [i, step] of plan.run.entries()) {
        want.phase("setup", step.command);
        const code = await want.shell(step.command);
        if (code !== 0) return code;
        writeJson(file, { epoch: wanted.epoch, steps: wanted.steps.slice(0, plan.keep + i + 1) } satisfies SetupRecord);
      }
      return 0;
    };
    if (isInstall(request.argv)) return installed && recorded?.epoch !== wanted.epoch ? setUp() : 0;
    const ready = installed && (plan.keep > 0 || wanted.steps.length === 0);
    let code = ready ? await provisionIfDue(want, digests.locks) : 0;
    if (code === 0) code = await setUp();
    if (code === 0 && !ready) code = await provisionIfDue(want, digests.locks);
    return code === 0 ? startIfDue(want) : code;
  });
}

async function provisionIfDue(want: PrepareWant, locks: string): Promise<number> {
  const { provision } = want.run.needs;
  if (!provision.length) return 0;
  const file = depotPaths(want.depot, want.run.repoKey).provisioned;
  const commands = digest(...provision);
  return withLock(path.join(path.dirname(file), "lock"), async () => {
    const recorded = readJson(file, parseProvision);
    if (!provisionDue(recorded, commands, locks, toolFingerprint())) return 0;
    for (const command of provision) {
      want.phase("provision", command);
      const code = await patiently(want, "provision", command);
      if (code !== 0) return code;
    }
    const earlier = recorded?.commands === commands ? recorded.locks.filter((seen) => seen !== locks) : [];
    writeJson(file, { commands, locks: [locks, ...earlier].slice(0, PROVISION_LOCKS), tools: toolFingerprint(), at: new Date().toISOString() } satisfies ProvisionRecord);
    return 0;
  });
}

/** The start commands, when this worktree has not run exactly them since the box booted: what they started does not outlive a stop. */
async function startIfDue(want: PrepareWant): Promise<number> {
  const { start } = want.run.needs;
  if (!start.length) return 0;
  const file = path.join(want.stateDir, "started");
  const mark = digest(want.boot, ...start);
  if (fs.readFileSync(file, { encoding: "utf8", flag: "a+" }) === mark) return 0;
  for (const command of start) {
    want.phase("start", command);
    const code = await patiently(want, "start", command);
    if (code !== 0) return code;
  }
  fs.writeFileSync(file, mark);
  return 0;
}

/** A provision or start command that fails on a box up for under 15 minutes, or one boat is still hydrating, is retried up to 3 times 20 s apart: that disk is slow, not broken. */
async function patiently(want: PrepareWant, what: "provision" | "start", command: string): Promise<number> {
  for (let retry = 0; ; retry++) {
    const code = await want.shell(command);
    if (code === 0 || retry === RETRIES || want.stopped()) return code;
    const uptime = uptimeSeconds();
    const why = uptime !== null && uptime < YOUNG_S ? "the box started minutes ago" : await hydrating() ? "the box's disk is still hydrating" : null;
    if (!why) return code;
    want.say(`[remote] ${what} step failed with exit ${code} while ${why}; retrying in ${RETRY_MS / 1000}s\n`);
    await sleep(RETRY_MS);
    if (want.stopped()) return code;
  }
}
