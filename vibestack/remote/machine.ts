// This machine's side of remote runs: which worktree a command is in, whether
// its repository opted in, where boxes come from, and where local state lives.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withLock } from "./lock.ts";
import type { PackRemote } from "./packs.ts";
import { parseRemoteProject, type RemoteProject } from "./project.ts";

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
export type ProviderConfig =
  | { kind: "ssh"; boxes: PoolBox[] }
  | { kind: "boat"; idleMinutes?: number; maxType?: BoatType; templates?: Record<string, string> };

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
  const ssh = url.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)[:/](.+?)(?:\.git)?\/?$/);
  const http = url.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/);
  const match = http ?? ssh;
  if (!match) return null;
  const [, host, repoPath] = match as unknown as [string, string, string];
  return { key: `${host}/${repoPath}`, https: `https://${host}/${repoPath}` };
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
  const spec: unknown = typeof raw.sharedCache === "object" && raw.sharedCache !== null ? raw.sharedCache.spec : undefined;
  return {
    defaultProvider: typeof raw.defaultProvider === "string" ? raw.defaultProvider : "",
    providers: raw.providers && typeof raw.providers === "object" ? raw.providers : {},
    homeFiles: Array.isArray(raw.homeFiles) ? raw.homeFiles : DEFAULT_MACHINE.homeFiles,
    onUnavailable: raw.onUnavailable === "local" ? "local" : "fail",
    ...spec === "rw" || spec === "r" || spec === "off" ? { sharedCache: { spec } } : {},
  };
}

/**
 * The machine's home files as a box receives them, [name, contents]. A turbo-cache.json with a `boxToken` travels as
 * its `apiUrl` and `boxToken` alone, so the write token never reaches a box; one that does not parse is not sent.
 */
export function boxHomeFiles(machine: Pick<MachineConfig, "homeFiles">, homeDir = home()): [string, Buffer][] {
  return machine.homeFiles.flatMap((file): [string, Buffer][] => {
    let bytes: Buffer;
    try { bytes = fs.readFileSync(path.join(homeDir, file)); } catch { return []; }
    if (path.normalize(file) !== TURBO_CACHE) return [[file, bytes]];
    let cache: unknown;
    try { cache = JSON.parse(bytes.toString("utf8")); } catch { return []; }
    const { apiUrl, boxToken } = typeof cache === "object" && cache !== null ? cache as Record<string, unknown> : {};
    return [[file, typeof boxToken === "string" ? Buffer.from(JSON.stringify({ apiUrl, boxToken }) + "\n") : bytes]];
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
  const file = machineConfigFile();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** Per-worktree local state that is a cache only: safe to lose. */
export function stateFile(kind: string, key: string): string {
  return path.join(ensureDir(path.join(cacheDir(), kind)), `${key}.json`);
}

export function readState<T>(kind: string, key: string): T | null {
  try { return JSON.parse(fs.readFileSync(stateFile(kind, key), "utf8")) as T; } catch { return null; }
}

export function writeState(kind: string, key: string, value: unknown) {
  const file = stateFile(kind, key);
  const scratch = `${file}.${process.pid}`;
  fs.writeFileSync(scratch, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(scratch, file);
}

/** A per-machine lock for slow provider steps (creating or resuming a sandbox). */
export const withLocalLock = <T>(name: string, body: () => Promise<T>) => withLock(path.join(cacheDir(), "locks", name), body, 15 * 60_000);
