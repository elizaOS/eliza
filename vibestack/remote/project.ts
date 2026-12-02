// What a project needs from a box: the committed `remote` key of
// vibestack.json. It never says where commands run; that is machine config.
// Pure: parsing, defaults, per-command requirements and routing.

export interface CommandOverride {
  memoryGb?: number;
  cpus?: number;
  /** Live two-way sync while the command runs (dev servers). */
  watch?: boolean;
  /** Never run remotely. */
  local?: boolean;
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
  /** Names of environment variables copied from the invoking shell. */
  env?: string[];
  /** Run in the box worktree before a command when `setupInputs` changed. */
  setup?: string[];
  setupInputs?: string[];
  /** Run once per box per digest of this list, after setup. */
  provision?: string[];
  timeoutMinutes?: number;
}

export interface Requirements {
  /** The run's memory limit. */
  readonly memoryBytes: number;
  /** What the box sets aside to admit the run: the limit when the project named one, else at most 2 GB. */
  readonly reserveBytes: number;
  readonly cpus: number;
  readonly watch: boolean;
  readonly local: boolean;
  readonly timeoutMs: number;
  readonly include: readonly string[];
  readonly outputs: readonly string[];
  readonly envNames: readonly string[];
  readonly setup: readonly string[];
  readonly setupInputs: readonly string[];
  readonly provision: readonly string[];
}

export const DEFAULTS = {
  memoryGb: 6,
  cpus: 4,
  include: ["**/.env", "**/.env.*", "**/.dev.vars", "**/.dev.vars.*"],
  outputs: ["gen/**", "**/gen/**"],
  setup: ["pnpm install --frozen-lockfile --prefer-offline"],
  setupInputs: ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", ".npmrc", "patches/**"],
  timeoutMinutes: 360,
} as const;

const WATCHED = /(?:^|:)(?:dev|start|serve|preview|studio|storybook|watch)(?::|$)/;
const GB = 1024 ** 3;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const KEYS = new Set(["memoryGb", "cpus", "commands", "include", "outputs", "env", "setup", "setupInputs", "provision", "timeoutMinutes"]);
const OVERRIDE_KEYS = new Set(["memoryGb", "cpus", "watch", "local"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
      case "memoryGb": out.memoryGb = positive(value, key, source, 4096); break;
      case "cpus": out.cpus = positive(value, key, source, 512); break;
      case "timeoutMinutes": out.timeoutMinutes = positive(value, key, source, 7 * 24 * 60); break;
      case "include": case "outputs": case "setupInputs": out[key] = strings(value, key, source, relativeGlob); break;
      case "env": out.env = strings(value, key, source, (name) => ENV_NAME.test(name)); break;
      case "setup": case "provision": out[key] = strings(value, key, source); break;
      case "commands": {
        if (!isRecord(value)) throw new Error(`${source}.commands must map script names to overrides`);
        out.commands = {};
        for (const [name, override] of Object.entries(value)) {
          if (!isRecord(override)) throw new Error(`${source}.commands.${name} must be an object`);
          const parsed: CommandOverride = {};
          for (const [field, item] of Object.entries(override)) {
            if (!OVERRIDE_KEYS.has(field)) {
              if (mode === "strict") throw new Error(`${source}.commands.${name}: unknown key "${field}"`);
              continue;
            }
            if (field === "watch" || field === "local") {
              if (typeof item !== "boolean") throw new Error(`${source}.commands.${name}.${field} must be true or false`);
              parsed[field] = item;
            } else parsed[field as "memoryGb" | "cpus"] = positive(item, `commands.${name}.${field}`, source, field === "cpus" ? 512 : 4096);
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
  return {
    memoryBytes,
    // Most runs peak well below their limit; reserving all of it would admit few at a time.
    reserveBytes: override.memoryGb === undefined ? Math.min(memoryBytes, 2 * GB) : memoryBytes,
    cpus: override.cpus ?? merged.cpus ?? DEFAULTS.cpus,
    watch: override.watch ?? (script !== null && WATCHED.test(script)),
    local: override.local ?? false,
    timeoutMs: (merged.timeoutMinutes ?? DEFAULTS.timeoutMinutes) * 60_000,
    include: merged.include ?? DEFAULTS.include,
    outputs: merged.outputs ?? DEFAULTS.outputs,
    envNames: merged.env ?? [],
    setup: merged.setup ?? DEFAULTS.setup,
    setupInputs: merged.setupInputs ?? DEFAULTS.setupInputs,
    provision: merged.provision ?? [],
  };
}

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

export const SHIMMED = ["pnpm", "npx", "pnpx", "vsr"] as const;
export type Tool = (typeof SHIMMED)[number];

export type Route =
  | { readonly where: "local" }
  | { readonly where: "remote"; readonly argv: readonly string[]; readonly script: string | null };

/** pnpm's own bookkeeping: cheap, about this machine, or interactive. */
const PNPM_LOCAL = new Set(["-v", "--version", "help", "-h", "--help", "config", "c", "get", "set", "store", "setup", "env",
  "self-update", "login", "logout", "adduser", "completion", "root", "bin", "server", "doctor"]);
/** pnpm options that take a value, so the subcommand is found after them. */
const PNPM_VALUE_FLAGS = new Set(["-C", "--dir", "--filter", "-F", "--workspace-dir", "--reporter", "--loglevel", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern"]);

/** vibestack commands about this machine: its remote runs, its worktrees and what fills its disk. */
const LOCAL_COMMANDS = new Set(["remote", "worktrees", "clean"]);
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

/** The name `commands` overrides are looked up by. */
export function scriptOf(tool: Tool, args: readonly string[]): string | null {
  if (tool === "vsr") return args[0]?.split("/").at(-1) ?? null;
  if (tool !== "pnpm") return args.find((arg) => !arg.startsWith("-")) ?? null;
  const { name, index } = pnpmSubcommand(args);
  if (name === "exec" || name === "dlx") return args.slice(index + 1).find((arg) => !arg.startsWith("-")) ?? null;
  return pnpmScript(args).name;
}

/** Pure. Decides where one shimmed invocation runs, given the project's requirements lookup. */
export function route(tool: Tool, args: readonly string[], needsFor: (script: string | null) => Requirements): Route {
  if (tool === "pnpm") {
    const { name } = pnpmSubcommand(args);
    if (name === null || PNPM_LOCAL.has(name)) return { where: "local" };
    const script = pnpmScript(args);
    if (LOCAL_SCRIPTS.has(`${script.name} ${pnpmSubcommand(args.slice(script.index + 1)).name}`)) return { where: "local" };
  }
  if (tool === "vsr" && args.length === 0) return { where: "local" };
  // Managing remote runs (`pnpm exec vibestack remote enable`) and this machine's checkouts (`worktrees`, `clean`) always happens here.
  if (args.some((arg, i) => /(?:^|\/)(?:vibestack|spec)(?:\.ts|\.js)?$/.test(arg) && LOCAL_COMMANDS.has(args[i + 1] ?? ""))) return { where: "local" };
  const script = scriptOf(tool, args);
  if (needsFor(script).local) return { where: "local" };
  const argv = tool === "pnpx" ? ["pnpm", "dlx", ...args] : tool === "vsr" ? [...args] : [tool, ...args];
  return { where: "remote", argv, script };
}
