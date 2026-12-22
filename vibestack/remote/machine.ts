// This machine's side of remote runs: which worktree a command is in, whether
// its repository opted in, where boxes come from, and where local state lives.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageFacts } from "./image.ts";
import { withLock, writeAtomically } from "./lock.ts";
import type { PackRemote } from "./packs.ts";
import { parseRemoteProject, type RemoteProject } from "./project.ts";
import { resolveProjectLayers } from "./presets.ts";
import { safePath } from "./tree.ts";

export interface Worktree {
  /** Absolute root; also the box path when the box allows it. */
  readonly path: string;
  readonly gitDir: string;
  /** Shared by every worktree of the repository: the opt-in marker lives here. */
  readonly commonDir: string;
  /** Names the box's bare repository. */
  readonly repoKey: string;
  /** Names this worktree's refs, state and (for boat) its sandbox. */
  readonly key: string;
  readonly origin: string | null;
}

export interface PoolBox { name: string; host: string; user?: string; port?: number; identityFile?: string; knownHostsFile?: string }
export type BoatType = "small" | "default" | "large" | "xlarge";
/** What boxes may do with the shared store of spec results: publish and import, import only, or neither. */
export type SpecSharing = PackRemote["mode"] | "off";
export const BOAT_TYPES: readonly { type: BoatType; memoryGb: number; cpus: number; rate?: number }[] = [
  { type: "small", memoryGb: 4, cpus: 2, rate: 0.5 },
  { type: "default", memoryGb: 8, cpus: 4, rate: 1 },
  { type: "large", memoryGb: 16, cpus: 8, rate: 2 },
  { type: "xlarge", memoryGb: 32, cpus: 16 },
];
export type ProviderConfig =
  | { kind: "ssh"; boxes: PoolBox[] }
  | {
    kind: "boat";
    idleMinutes?: number;
    /** Hours a vibestack sandbox may stay stopped before gc deletes it; the next command makes a new one from the image. */
    deleteStoppedAfterHours?: number;
    maxType?: BoatType;
    templates?: Record<string, string | ImageFacts>;
    templateFacts?: Record<string, ImageFacts>;
  };

export interface MachineConfig {
  defaultProvider: string;
  providers: Record<string, ProviderConfig>;
  /** Files under $HOME copied to the box's $HOME when they change (turbo cache credentials, .npmrc); see boxHomeFiles. */
  homeFiles: string[];
  /** What a shimmed command does when no box can run it. */
  onUnavailable: "fail" | "local";
  /** Unset: "rw" when turbo-cache.json has a boxToken; without one boxes never share spec results. */
  sharedCache?: { spec: SpecSharing };
}

/** The per-repository opt-in, in the git common dir so every worktree (and branch) sees it. */
export interface RepoMarker {
  provider?: string;
  box?: string;
  /** Stands in for vibestack.json#remote on branches that predate it. */
  project?: RemoteProject;
}

export const MARKER = "vibestack-remote.json";
export const EXIT_UNAVAILABLE = 75;

const home = () => os.homedir();
export const configDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "vibestack");
export const cacheDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(home(), ".cache"), "vibestack", "remote");
/** Short on purpose: unix socket paths are limited to ~104 bytes. */
export const controlDir = () => path.join(home(), ".cache", "vibestack", "cm");
export const machineConfigFile = () => path.join(configDir(), "remote.json");

export function ensureDir(dir: string, mode = 0o700): string {
  fs.mkdirSync(dir, { recursive: true, mode });
  return dir;
}

export const digest = (value: string | Buffer, length = 12) => createHash("sha256").update(value).digest("hex").slice(0, length);

const slug = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 60) || "repo";

/** github.com/owner/name, without credentials or .git, for keys and seeding. */
export function normalizeOrigin(url: string): { key: string; https: string | null } | null {
  const spelled = url.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u115f\u1160\u17b4\u17b5\u2800\u3164\uffa0\ufff0-\ufff8\u0000-\u001f\u007f-\u009f]/gu, "").trim();
  // A respelled origin (invisible/control characters folded away) is
  // refused, not cleaned into the clean origin's key.
  if (spelled !== url.trim()) return null;
  let host: string | undefined;
  let repoPath: string | undefined;
  if (/^(?:ssh|https?):\/\//i.test(spelled)) {
    try {
      const parsed = new URL(spelled);
      // An ssh port is transport detail and drops; an http(s) port is
      // part of the server identity and stays in the key and seeding.
      host = parsed.protocol === "ssh:" || !parsed.port ? parsed.hostname : `${parsed.hostname}:${parsed.port}`;
      repoPath = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    const scp = spelled.match(/^[^@/]+@([^:/]+)[:/](.+?)$/);
    if (!scp) return null;
    host = scp[1];
    repoPath = scp[2];
  }
  const cleanPath = (repoPath ?? "").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!host || !cleanPath) return null;
  const cleanHost = host.toLowerCase();
  return { key: `${cleanHost}/${cleanPath}`, https: `https://${cleanHost}/${cleanPath}` };
}

export function findWorktree(cwd: string): Worktree | null {
  let out: string;
  try {
    out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const [root, gitDir, commonDir] = out.trim().split("\n") as [string, string, string];
  const origin = originOf(commonDir);
  const normalized = origin ? normalizeOrigin(origin) : null;
  const repoKey = normalized
    ? `${slug(normalized.key.split("/").slice(1).join("-"))}-${digest(normalized.key, 6)}`
    : `${slug(path.basename(path.dirname(commonDir)))}-${digest(commonDir, 6)}`;
  return { path: root, gitDir, commonDir, repoKey, key: `${slug(path.basename(root))}-${digest(`${root}\0${repoKey}`, 10)}`, origin };
}

/** remote.origin.url from the repository's config file, without spawning git. */
export function originOf(commonDir: string): string | null {
  let config: string;
  try { config = fs.readFileSync(path.join(commonDir, "config"), "utf8"); } catch { return null; }
  const section = config.split(/^\s*\[/m).find((block) => /^remote\s+"origin"\s*\]/.test(block));
  return section?.match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1] ?? null;
}

export function readMarker(worktree: Pick<Worktree, "commonDir">): RepoMarker | null {
  const file = path.join(worktree.commonDir, MARKER);
  if (!fs.existsSync(file)) return null;
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8") || "{}");
  if (typeof raw !== "object" || raw === null) return {};
  const marker = raw as Record<string, unknown>;
  return {
    ...(typeof marker.provider === "string" ? { provider: marker.provider } : {}),
    ...(typeof marker.box === "string" ? { box: marker.box } : {}),
    ...(marker.project !== undefined ? { project: parseRemoteProject(marker.project, `${MARKER}: project`, "lenient") } : {}),
  };
}

export function writeMarker(worktree: Pick<Worktree, "commonDir">, marker: RepoMarker | null) {
  const file = path.join(worktree.commonDir, MARKER);
  if (marker === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n");
}

/** vibestack.json#remote, or package.json#vibestack.remote, read leniently. */
export function readProject(root: string): RemoteProject | null {
  for (const [file, pick] of [["vibestack.json", (v: Record<string, unknown>) => v.remote], ["package.json", (v: Record<string, unknown>) => (v.vibestack as Record<string, unknown> | undefined)?.remote]] as const) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) continue;
    try {
      const value = pick(JSON.parse(fs.readFileSync(full, "utf8")) as Record<string, unknown>);
      if (value !== undefined) return parseRemoteProject(value, `${file}: remote`, "lenient");
    } catch (error) {
      throw new Error(`${full}: ${(error as Error).message}`, { cause: error });
    }
  }
  return null;
}

export function readProjectLayers(
  worktree: Pick<Worktree, "path" | "commonDir">,
  defaultProvision?: (root: string) => readonly string[],
): RemoteProject[] {
  return resolveProjectLayers(worktree.path, readMarker(worktree)?.project, readProject(worktree.path), defaultProvision);
}

const TURBO_CACHE = ".config/vibestack/turbo-cache.json";
const DEFAULT_MACHINE: MachineConfig = {
  defaultProvider: "",
  providers: {},
  homeFiles: [TURBO_CACHE],
  onUnavailable: "fail",
};

export function loadMachine(): MachineConfig {
  const file = machineConfigFile();
  if (!fs.existsSync(file)) return structuredClone(DEFAULT_MACHINE);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MachineConfig>;
  return {
    defaultProvider: typeof raw.defaultProvider === "string" ? raw.defaultProvider : "",
    providers: raw.providers && typeof raw.providers === "object" ? raw.providers : {},
    homeFiles: Array.isArray(raw.homeFiles) ? raw.homeFiles : DEFAULT_MACHINE.homeFiles,
    onUnavailable: raw.onUnavailable === "local" ? "local" : "fail",
    ...sharedCacheOf(raw.sharedCache, file),
  };
}

/**
 * The machine's grant for sharing spec results between boxes. Absent means the default; anything but
 * `{ "spec": "rw" | "r" | "off" }` is an error naming the file, never a grant: a mistyped "off" must not publish.
 */
export function sharedCacheOf(raw: unknown, source: string): Pick<MachineConfig, "sharedCache"> {
  if (raw === undefined) return {};
  const isObject = typeof raw === "object" && raw !== null && !Array.isArray(raw);
  const spec: unknown = isObject && Object.keys(raw).every((key) => key === "spec") ? (raw as { spec?: unknown }).spec : null;
  if (spec === undefined) return {};
  if (spec !== "rw" && spec !== "r" && spec !== "off") throw new Error(`${source}: sharedCache must be { "spec": "rw" | "r" | "off" }, not ${JSON.stringify(raw)}`);
  return { sharedCache: { spec } };
}

/**
 * The machine's home files as a box receives them, [name, contents]. A turbo-cache.json with a `boxToken` travels as
 * its `apiUrl` and `boxToken` alone, so the write token never reaches a box; one that does not parse is not sent.
 */
export function boxHomeFiles(machine: Pick<MachineConfig, "homeFiles">, homeDir = home()): [string, Buffer][] {
  const resolvedHome = path.resolve(homeDir);
  return machine.homeFiles.flatMap((file): [string, Buffer][] => {
    const normalized = file.replaceAll("\\", "/");
    if (!safePath(normalized)) return [];
    const full = path.resolve(resolvedHome, normalized);
    if (full !== resolvedHome && !full.startsWith(resolvedHome + path.sep)) return [];
    let bytes: Buffer;
    try { bytes = fs.readFileSync(full); } catch { return []; }
    if (path.posix.normalize(normalized) !== TURBO_CACHE) return [[normalized, bytes]];
    let cache: unknown;
    try { cache = JSON.parse(bytes.toString("utf8")); } catch { return []; }
    const { apiUrl, boxToken } = typeof cache === "object" && cache !== null ? cache as Record<string, unknown> : {};
    return [[normalized, typeof boxToken === "string" ? Buffer.from(JSON.stringify({ apiUrl, boxToken }) + "\n") : bytes]];
  });
}

/** The shared spec-result store a run's box may use: this machine's Turbo cache with its box token, as sharedCache.spec allows. */
export function packRemote(machine: Pick<MachineConfig, "sharedCache">, homeDir = home()): PackRemote | null {
  let cache: unknown;
  try { cache = JSON.parse(fs.readFileSync(path.join(homeDir, TURBO_CACHE), "utf8")); } catch { return null; }
  const { apiUrl, boxToken } = typeof cache === "object" && cache !== null ? cache as Record<string, unknown> : {};
  const mode = machine.sharedCache?.spec ?? "rw";
  return typeof apiUrl === "string" && typeof boxToken === "string" && mode !== "off" ? { apiUrl, token: boxToken, mode } : null;
}

export function saveMachine(config: MachineConfig) {
  ensureDir(configDir());
  writeAtomically(machineConfigFile(), JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
}

/** Per-worktree local state that is a cache only: safe to lose. */
export function stateFile(kind: string, key: string): string {
  return path.join(ensureDir(path.join(cacheDir(), kind)), `${key}.json`);
}

export function readState<T>(kind: string, key: string): T | null {
  try { return JSON.parse(fs.readFileSync(path.join(cacheDir(), kind, `${key}.json`), "utf8")) as T; } catch { return null; }
}

export function writeState(kind: string, key: string, value: unknown) {
  writeAtomically(stateFile(kind, key), JSON.stringify(value) + "\n", { mode: 0o600 });
}

/** A per-machine lock for slow provider steps (creating or resuming a sandbox). */
export const withLocalLock = <T>(name: string, body: () => T | Promise<T>) => withLock(path.join(cacheDir(), "locks", name), body, 15 * 60_000);

/** The real binary for a shimmed tool: the next one on PATH after the shim's directory. */
function realBinary(tool: string): string | null {
  const shimDir = process.env.VIBESTACK_SHIM_DIR;
  const resolvedShimDir = shimDir ? path.resolve(shimDir) : null;
  let realShimDir: string | null = null;
  if (shimDir) {
    try { realShimDir = fs.realpathSync(shimDir); } catch { realShimDir = null; }
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || (resolvedShimDir && path.resolve(dir) === resolvedShimDir)) continue;
    const candidate = path.join(dir, tool);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const real = fs.realpathSync(candidate);
      if (realShimDir && (real === realShimDir || real.startsWith(realShimDir + path.sep))) continue;
      return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/** A directory that does not exist, first on PATH where remote runs are off: task runners that drop other variables pass PATH on. */
export const REMOTE_OFF_PATH = "/vibestack-remote-off";

/** Whether this process runs its commands here: `VIBESTACK_REMOTE=off`, on the box, or below a command that ran here and a task runner that dropped the variable. */
export const remoteOff = (env: NodeJS.ProcessEnv = process.env): boolean =>
  Boolean(env.VIBESTACK_REMOTE_SIDE) || (env.VIBESTACK_REMOTE === undefined
    ? (env.PATH ?? "").split(path.delimiter).includes(REMOTE_OFF_PATH)
    : /^(?:off|0|false|no)$/.test(env.VIBESTACK_REMOTE));

export function runLocal(argv: readonly string[], cwd: string): Promise<number> {
  const binary = realBinary(argv[0]!) ?? argv[0]!;
  const PATH = (process.env.PATH ?? "").split(path.delimiter).includes(REMOTE_OFF_PATH) ? process.env.PATH : [REMOTE_OFF_PATH, process.env.PATH].filter(Boolean).join(path.delimiter);
  return new Promise((resolve) => {
    const child = spawn(binary, argv.slice(1), { cwd, stdio: "inherit", env: { ...process.env, VIBESTACK_REMOTE: "off", PATH } });
    const relay = (signal: NodeJS.Signals) => () => child.kill(signal);
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [signal, relay(signal)] as const);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const done = (code: number) => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(code);
    };
    child.on("error", (error) => { process.stderr.write(`${error.message}\n`); done(127); });
    child.on("close", (code, signal) => done(code ?? 128 + (signal ? os.constants.signals[signal] : 0)));
  });
}
