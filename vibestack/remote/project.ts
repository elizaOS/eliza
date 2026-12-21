// What a project needs from a box: the committed `remote` key of
// vibestack.json. It never says where commands run; that is machine config.
// Pure: parsing, defaults, per-command requirements and routing.
import path from "node:path";
import type { Lifetime } from "./job.ts";

export interface CommandOverride {
  memoryGb?: number;
  cpus?: number;
  /** Live two-way sync while the command runs (dev servers). */
  watch?: boolean;
  /** Never run remotely. */
  local?: boolean;
  /** This command's own `timeoutMinutes` and `stallMinutes`: a long cold check, a proof that thinks in silence. */
  timeoutMinutes?: number;
  stallMinutes?: number;
}

export interface RemoteProject {
  /** Per-run memory limit and admission reservation. */
  memoryGb?: number;
  cpus?: number;
  /** Overrides keyed by pnpm script or subcommand name; "*" matches any. */
  commands?: Record<string, CommandOverride>;
  /** Ignored paths that travel both ways: secret files, outputs you want back. */
  include?: string[];
  /** Ignored paths that only come back from the box: generated files the laptop never sends. */
  outputs?: string[];
  /** Ignored or generated paths that stay on the box when a run ends, until `vsr pull` asks for them. */
  lazyOutputs?: string[];
  /** Environment for the command: a name is copied from the invoking shell, `NAME=value` sets it whatever the shell holds. */
  env?: string[];
  /** Run in the box worktree before a command when `setupInputs` changed. */
  setup?: string[];
  setupInputs?: string[];
  /** Run when this list, a lockfile among `setupInputs` or a file among `provisionInputs` changes, or a tool it installed is gone: what the box needs installed. */
  provision?: string[];
  /** Files beside the lockfiles that decide what `provision` installs, such as a vendored tool's own list of versions. */
  provisionInputs?: string[];
  /** Run once per boot of the box in each worktree, after setup and provision: what a command needs running, such as a local database. */
  start?: string[];
  /** The most a command that is not watched may run, whoever is connected. */
  timeoutMinutes?: number;
  /** A command that is not watched, whose processes used no CPU and wrote nothing for this long, is stopped. */
  stallMinutes?: number;
  /** How long a watched command (a dev server) outlives a client that went silent. */
  detachHours?: number;
  /** The exact Node version on the box, e.g. "26.13.1". */
  node?: string;
}

export interface Requirements {
  /** The run's memory limit. */
  readonly memoryBytes: number;
  /** What the box sets aside to admit the run: the limit when the project named one, else at most 2 GB. */
  readonly reserveBytes: number;
  /** The limit setup, provision and start run under: the project's largest command's, since they serve every command. */
  readonly setupMemoryBytes: number;
  readonly cpus: number;
  readonly watch: boolean;
  readonly local: boolean;
  /** How the run ends when nobody ends it; `service` exactly when `watch`. */
  readonly lifetime: Lifetime;
  readonly include: readonly string[];
  readonly outputs: readonly string[];
  readonly lazyOutputs: readonly string[];
  /** Variables copied from the invoking shell. */
  readonly envNames: readonly string[];
  /** Variables the project sets itself; they win over the shell's. */
  readonly envValues: Readonly<Record<string, string>>;
  readonly setup: readonly string[];
  readonly setupInputs: readonly string[];
  readonly provision: readonly string[];
  readonly provisionInputs: readonly string[];
  readonly start: readonly string[];
  /** The exact Node version commands run with on the box: "26.13.1". */
  readonly node: string;
}

export const DEFAULTS = {
  memoryGb: 6,
  cpus: 4,
  include: ["**/.env", "**/.env.*", "**/.dev.vars", "**/.dev.vars.*"],
  outputs: ["gen/**", "**/gen/**"],
  lazyOutputs: ["gen/traces/**", "**/gen/traces/**"],
  setup: ["pnpm install --frozen-lockfile --prefer-offline"],
  setupInputs: ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", ".npmrc", "patches/**"],
  /** A vendored vibestack names the Dafny its doctor installs in its own source, not in a lockfile. */
  provisionInputs: ["**/vibestack/doctor.ts"],
  timeoutMinutes: 1440,
  stallMinutes: 45,
  detachHours: 12,
} as const;

/** The box's Node unless the project names one: exact, so every box of a repository computes the same cache keys. */
export const BOX_NODE = "26.13.1";
const NODE_VERSION = /^\d+\.\d+\.\d+$/;

const WATCHED = /(?:^|:)(?:dev|start|serve|preview|studio|storybook|watch)(?::|$)/;
const GB = 1024 ** 3;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The keys of `remote` in vibestack.json. */
export const KEYS = new Set(["memoryGb", "cpus", "commands", "include", "outputs", "lazyOutputs", "env", "setup", "setupInputs", "provision", "provisionInputs", "start", "timeoutMinutes", "stallMinutes", "detachHours", "node"]);
/** The numbers a project sets, for every command or for one, and the most each may be. */
export const LIMITS = { memoryGb: 4096, cpus: 512, timeoutMinutes: 7 * 24 * 60, stallMinutes: 7 * 24 * 60 } as const;
const isLimit = (key: string): key is keyof typeof LIMITS => Object.hasOwn(LIMITS, key);
/** A variable's name, or `NAME=value`. */
const ENV_ENTRY = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/s;

function positive(value: unknown, field: string, source: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) throw new Error(`${source}.${field} must be a number between 0 and ${max}`);
  return value;
}

function strings(value: unknown, field: string, source: string, check?: (item: string) => boolean): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0 && (!check || check(item)))) {
    throw new Error(`${source}.${field} must be a list of ${check ? "valid " : ""}non-empty strings`);
  }
  return value as string[];
}

const relativeGlob = (item: string) => !item.startsWith("/") && !item.split("/").includes("..");

/**
 * "strict" rejects unknown keys (the repo's own config check); "lenient"
 * ignores them (the machine-installed client reading an older or newer branch).
 */
export function parseRemoteProject(raw: unknown, source: string, mode: "strict" | "lenient"): RemoteProject {
  if (!isRecord(raw)) throw new Error(`${source} must be an object`);
  const out: RemoteProject = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KEYS.has(key)) {
      if (mode === "strict") throw new Error(`${source}: unknown key "${key}"`);
      continue;
    }
    switch (key) {
      case "memoryGb": case "cpus": case "timeoutMinutes": case "stallMinutes": out[key] = positive(value, key, source, LIMITS[key]); break;
      case "detachHours": out.detachHours = positive(value, key, source, 7 * 24); break;
      case "include": case "outputs": case "lazyOutputs": case "setupInputs": case "provisionInputs": out[key] = strings(value, key, source, relativeGlob); break;
      case "env": out.env = strings(value, key, source, (entry) => ENV_ENTRY.test(entry)); break;
      case "setup": case "provision": case "start": out[key] = strings(value, key, source); break;
      case "node":
        if (typeof value !== "string" || !NODE_VERSION.test(value)) throw new Error(`${source}.node must be an exact version such as "${BOX_NODE}"`);
        out.node = value;
        break;
      case "commands": {
        if (!isRecord(value)) throw new Error(`${source}.commands must map script names to overrides`);
        out.commands = {};
        for (const [name, override] of Object.entries(value)) {
          if (!isRecord(override)) throw new Error(`${source}.commands.${name} must be an object`);
          const parsed: CommandOverride = {};
          for (const [field, item] of Object.entries(override)) {
            if (field === "watch" || field === "local") {
              if (typeof item !== "boolean") throw new Error(`${source}.commands.${name}.${field} must be true or false`);
              parsed[field] = item;
            } else if (isLimit(field)) parsed[field] = positive(item, `commands.${name}.${field}`, source, LIMITS[field]);
            else if (mode === "strict") throw new Error(`${source}.commands.${name}: unknown key "${field}"`);
          }
          out.commands[name] = parsed;
        }
        break;
      }
    }
  }
  return out;
}

/** Later layers win. `script` is the pnpm script or subcommand, or null. */
export function requirementsFor(layers: readonly RemoteProject[], script: string | null): Requirements {
  const merged: RemoteProject = Object.assign({}, ...layers);
  const overrides = layers.map((layer) => ({ ...layer.commands?.["*"], ...(script ? layer.commands?.[script] : undefined) }));
  const override: CommandOverride = Object.assign({}, ...overrides);
  const memoryBytes = Math.round((override.memoryGb ?? merged.memoryGb ?? DEFAULTS.memoryGb) * GB);
  const watch = override.watch ?? (script !== null && WATCHED.test(script));
  const env = (merged.env ?? []).map((entry) => ENV_ENTRY.exec(entry)!);
  const commandNames = new Set(layers.flatMap((layer) => Object.keys(layer.commands ?? {})));
  const mergedCommands: CommandOverride[] = [...commandNames].map((name) => Object.assign({}, ...layers.map((layer) => ({ ...layer.commands?.["*"], ...layer.commands?.[name] }))));
  const largestGb = Math.max(merged.memoryGb ?? DEFAULTS.memoryGb, ...mergedCommands.flatMap((command) => (command.local ? [] : [command.memoryGb ?? 0])));
  return {
    memoryBytes,
    setupMemoryBytes: Math.max(memoryBytes, Math.round(largestGb * GB)),
    // Most runs peak well below their limit; reserving all of it would admit few at a time.
    reserveBytes: override.memoryGb === undefined ? Math.min(memoryBytes, 2 * GB) : memoryBytes,
    cpus: override.cpus ?? merged.cpus ?? DEFAULTS.cpus,
    watch,
    local: override.local ?? false,
    lifetime: watch
      ? { kind: "service", orphanMs: (merged.detachHours ?? DEFAULTS.detachHours) * 3_600_000 }
      : {
        kind: "result",
        ceilingMs: (override.timeoutMinutes ?? merged.timeoutMinutes ?? DEFAULTS.timeoutMinutes) * 60_000,
        stallMs: (override.stallMinutes ?? merged.stallMinutes ?? DEFAULTS.stallMinutes) * 60_000,
      },
    include: merged.include ?? DEFAULTS.include,
    outputs: merged.outputs ?? DEFAULTS.outputs,
    lazyOutputs: merged.lazyOutputs ?? DEFAULTS.lazyOutputs,
    envNames: env.flatMap(([, name, value]) => (value === undefined ? [name!] : [])),
    envValues: Object.fromEntries(env.flatMap(([, name, value]) => (value === undefined ? [] : [[name!, value]]))),
    setup: merged.setup ?? DEFAULTS.setup,
    setupInputs: merged.setupInputs ?? DEFAULTS.setupInputs,
    provision: merged.provision ?? [],
    provisionInputs: merged.provisionInputs ?? DEFAULTS.provisionInputs,
    start: merged.start ?? [],
    node: merged.node ?? BOX_NODE,
  };
}

const matches = (globs: readonly string[], file: string) => globs.some((glob) => path.matchesGlob(file, glob));

/** Pure. Whether the laptop never sends `file` and only takes it back: an ignored file among `outputs`. */
export const isOutput = (needs: Pick<Requirements, "outputs">, file: string): boolean => matches(needs.outputs, file);

/**
 * Pure. Whether a file a run left on the box comes back to the laptop when the run ends: every file but
 * a lazy output, which stays on the box until `vsr pull` asks for it. The box's result tree and the
 * state it takes the laptop to hold are both built with it.
 */
export const returnsToLaptop = (needs: Pick<Requirements, "lazyOutputs">, file: string): boolean => !matches(needs.lazyOutputs, file);

/** The box this project needs: room for its largest remote command, so the box is sized once, not per command. */
export function boxRequirements(layers: readonly RemoteProject[]): { memoryBytes: number; cpus: number } {
  const merged: RemoteProject = Object.assign({}, ...layers);
  const names = new Set(layers.flatMap((layer) => Object.keys(layer.commands ?? {})));
  const needs = [...names].map((name) => requirementsFor(layers, name)).filter((need) => !need.local);
  return {
    memoryBytes: Math.max(Math.round((merged.memoryGb ?? DEFAULTS.memoryGb) * GB), ...needs.map((need) => need.memoryBytes)),
    cpus: Math.max(merged.cpus ?? DEFAULTS.cpus, ...needs.map((need) => need.cpus)),
  };
}

/** The share of a box's memory its runs may use together: the rest is the system's, and what a run's own limit grows into. */
export const BOX_SHARE = 0.9;

/**
 * Pure. The memory limit a run starts with: what the box can spare it, its ceiling less what the other runs reserved,
 * and never less than the limit its command asked for (capped at the ceiling). A run alone on a box grows into all of
 * it, on a bigger box into more; the reservation, not the limit, is what keeps runs from crowding each other.
 */
export function spareLimit(asked: number, ceiling: number, othersReserved: number): number {
  return Math.max(Math.min(asked, ceiling), ceiling - othersReserved);
}

/** Pure. What a cgroup holds that the kernel cannot take back: memory.current less its page cache, shared memory kept. */
export function workingSet(current: number, stat: string): number {
  const field = (name: string) => Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);
  return Math.max(0, current - field("file") + field("shmem"));
}

/**
 * Pure. What to say when the kernel killed a process of `command` for memory. A kill from the slice (the runs together
 * filled what they share, this one under its own limit) asks nothing of the command. One at a limit near all a run
 * may have on the box (85% of it, beside the 90% runs share) means it used the whole box, so it must run fewer things
 * at once: no larger reservation or plan helps. One at any smaller limit means other runs held the rest, so a larger
 * reservation makes it wait until that much is free.
 */
export function oomAdvice(o: { command: string; cause?: "limit" | "slice"; limitBytes: number; requestedBytes: number; boxBytes: number; key: string }): string {
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  if (o.cause === "slice") {
    return `out of memory: the runs on this box together filled the memory they share (${gb(o.boxBytes)} GB box), and the kernel killed a process of ${o.command} while it was under its own ${gb(o.limitBytes)} GB limit`;
  }
  return o.limitBytes >= 0.85 * o.boxBytes
    ? `out of memory: ${o.command} used all ${gb(o.limitBytes)} GB a run may have on this box (${gb(o.boxBytes)} GB); run fewer of its tasks or test workers at once (TURBO_CONCURRENCY, VITEST_MAX_WORKERS in remote.env)`
    : `out of memory: ${o.command} hit its ${gb(o.limitBytes)} GB limit while other runs held the rest of the box (${gb(o.boxBytes)} GB); raise ${o.key} in vibestack.json so it waits until that much is free`;
}

/**
 * Pure. Whether a run reserving `bytes` may start: at once when nothing runs and no run asked before it; else when what
 * runs take, its reservation and the reservation of the run that has waited longest fit the share runs have, so a large
 * run is not passed over forever; and when it has waited past the box's bound with no run ahead of it.
 */
export function admitsRun(o: { held: number; total: number; bytes: number; running: number; ahead: number | undefined; overdue: boolean }): boolean {
  if (o.ahead === undefined && (o.running === 0 || o.overdue)) return true;
  return o.held + o.bytes + (o.ahead ?? 0) <= o.total;
}

/**
 * Pure. What runs take of the share they have between them: each run what it reserved or what it holds, whichever is
 * more, since a run that grew past its reservation cannot give that back to a newcomer; and never less than the slice
 * they all sit in holds, setups and what no reservation names included.
 */
export function heldByRuns(runs: readonly { readonly reserved: number; readonly holds: number }[], sliceHolds: number): number {
  return Math.max(sliceHolds, runs.reduce((sum, run) => sum + Math.max(run.reserved, run.holds), 0));
}

export const SHIMMED = ["pnpm", "npx", "pnpx", "vsr"] as const;
export type Tool = (typeof SHIMMED)[number];

/** What `vsr` answers itself, about this worktree's box, its runs and files there, instead of running a program of that name on it. */
const RUNNER_COMMANDS = ["runs", "attach", "cancel", "pull", "status", "help"] as const;
type RunnerCommand = (typeof RUNNER_COMMANDS)[number];
const isRunnerCommand = (name: string | undefined): name is RunnerCommand => RUNNER_COMMANDS.some((command) => command === name);

export type Route =
  | { readonly where: "local" }
  | { readonly where: "runner"; readonly command: RunnerCommand; readonly args: readonly string[] }
  | { readonly where: "remote"; readonly argv: readonly string[]; readonly script: string | null };

/** pnpm's own bookkeeping: cheap, about this machine, or interactive. */
const PNPM_LOCAL = new Set(["-v", "--version", "help", "-h", "--help", "config", "c", "get", "set", "store", "setup", "env",
  "self-update", "login", "logout", "adduser", "completion", "root", "bin", "server", "doctor"]);
/** pnpm options that take a value, so the subcommand is found after them. */
const PNPM_VALUE_FLAGS = new Set(["-C", "--dir", "--filter", "-F", "--workspace-dir", "--reporter", "--loglevel", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern"]);

/** vibestack commands about this machine: its remote runs, its worktrees, local devices and what fills its disk. */
const LOCAL_COMMANDS = new Set(["remote", "worktrees", "clean", "device"]);
/** Project scripts about this machine, with their subcommand: `cli device` serves the app to phones on its network. */
const LOCAL_SCRIPTS = new Set(["cli device"]);

/** The first positional argument of a pnpm command line. */
export function pnpmSubcommand(args: readonly string[]): { name: string | null; index: number } {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (PNPM_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg === "-v" || arg === "--version" || arg === "-h" || arg === "--help") return { name: arg, index: i };
    if (arg.startsWith("-")) continue;
    return { name: arg, index: i };
  }
  return { name: null, index: -1 };
}

/** The script a pnpm command line runs, by name or through `run`, and its position. */
function pnpmScript(args: readonly string[]): { name: string | null; index: number } {
  const command = pnpmSubcommand(args);
  if (command.name !== "run" && command.name !== "run-script") return command;
  const script = pnpmSubcommand(args.slice(command.index + 1));
  return { name: script.name, index: command.index + 1 + script.index };
}

/** `env` options that take a value. */
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-P", "-a", "--argv0"]);

/** The command line `env [options] [NAME=value]... command...` runs; `-S "a b"` splits its value into words of it. */
function afterEnv(args: readonly string[]): readonly string[] {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-S" || arg === "--split-string") return afterEnv([...(args[i + 1] ?? "").split(/\s+/).filter(Boolean), ...args.slice(i + 2)]);
    if (arg.startsWith("--split-string=")) return afterEnv([...arg.slice(15).split(/\s+/).filter(Boolean), ...args.slice(i + 1)]);
    if (ENV_VALUE_FLAGS.has(arg)) i++;
    else if (arg === "--") return args.slice(i + 1);
    else if (!arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) return args.slice(i);
  }
  return [];
}

/** The name of a program's command line, through `env` and into the shimmed tools it runs: `env -u X pnpm verify` is `verify`. */
function programScript(argv: readonly string[]): string | null {
  const name = argv[0]?.split("/").at(-1);
  if (name === "env") return programScript(afterEnv(argv.slice(1)));
  if (name === "npm") return pnpmScript(argv.slice(1)).name;
  return SHIMMED.some((tool) => tool === name) ? scriptOf(name as Tool, argv.slice(1)) : name ?? null;
}

/** The name `commands` overrides are looked up by. */
export function scriptOf(tool: Tool, args: readonly string[]): string | null {
  if (tool === "vsr") return programScript(args);
  if (tool !== "pnpm") return args.find((arg) => !arg.startsWith("-")) ?? null;
  const { name, index } = pnpmSubcommand(args);
  if (name === "exec" || name === "dlx") {
    const rest = args.slice(index + 1);
    const program = rest.findIndex((arg) => !arg.startsWith("-"));
    return program < 0 ? null : programScript(rest.slice(program));
  }
  return pnpmScript(args).name;
}


/** The argument naming the program an invocation runs: after `exec`/`dlx`, the script of a `run`, or the file a runtime is handed. */
function invokedIndex(tool: Tool, args: readonly string[]): number {
  let at = -1;
  if (tool === "pnpm") {
    const command = pnpmSubcommand(args);
    if (command.name === "exec" || command.name === "dlx") {
      at = args.findIndex((arg, i) => i > command.index && !arg.startsWith("-"));
    } else {
      at = pnpmScript(args).index;
    }
  } else if (tool === "vsr") {
    at = args.length && !args[0]!.startsWith("-") ? 0 : -1;
  } else {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-p" || args[i] === "--package") i++;
      else if (!args[i]!.startsWith("-")) { at = i; break; }
    }
  }
  if (at >= 0 && args[at]!.split("/").at(-1) === "env") {
    let command = -1;
    for (let i = at + 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "-S" || arg === "--split-string" || arg.startsWith("--split-string=")) break;
      if (ENV_VALUE_FLAGS.has(arg)) i++;
      else if (arg === "--") { command = i + 1 < args.length ? i + 1 : -1; break; }
      else if (!arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { command = i; break; }
    }
    at = command;
  }
  const program = at >= 0 ? args[at]!.split("/").at(-1)!.replace(/\.(?:ts|js|mjs|cjs)$/, "") : "";
  if (program !== "node" && program !== "bun" && program !== "tsx" && program !== "ts-node") return at;
  for (let i = at + 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") return -1;
    if (["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions"].includes(arg)) i++;
    else if (!arg.startsWith("-")) return i;
  }
  return -1;
}

/** Pure. Decides where one shimmed invocation runs, given the project's requirements lookup. */
export function route(tool: Tool, args: readonly string[], needsFor: (script: string | null) => Requirements): Route {
  if (tool === "pnpm") {
    const { name } = pnpmSubcommand(args);
    if (name === null || PNPM_LOCAL.has(name)) return { where: "local" };
    const script = pnpmScript(args);
    if (LOCAL_SCRIPTS.has(`${script.name} ${pnpmSubcommand(args.slice(script.index + 1)).name}`)) return { where: "local" };
  }
  if (tool === "vsr" && (args.length === 0 || args[0] === "--help" || args[0] === "-h")) return { where: "runner", command: "help", args: [] };
  if (tool === "vsr" && isRunnerCommand(args[0])) return { where: "runner", command: args[0], args: args.slice(1) };
  // Managing remote runs (`pnpm exec vibestack remote enable`) and this machine's checkouts (`worktrees`, `clean`) always happens here:
  // only when vibestack/spec is the program invoked, not an argument some other program is handed.
  const invoked = invokedIndex(tool, args);
  if (invoked >= 0 && /(?:^|\/)(?:vibestack|spec)(?:\.ts|\.js)?$/.test(args[invoked]!) && LOCAL_COMMANDS.has(args[invoked + 1] ?? "")) return { where: "local" };
  const script = scriptOf(tool, args);
  if (needsFor(script).local) return { where: "local" };
  const argv = tool === "pnpx" ? ["pnpm", "dlx", ...args] : tool === "vsr" ? [...args] : [tool, ...args];
  return { where: "remote", argv, script };
}
